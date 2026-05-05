import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';
import dotenv from 'dotenv';
import Stripe from 'stripe';

dotenv.config();

const app = express();
const PORT = process.env.PORT || 5000;

if (!process.env.STRIPE_SECRET_KEY) {
  console.error('WARNING: STRIPE_SECRET_KEY not set. Stripe endpoints will fail.');
}
const stripe = new Stripe(process.env.STRIPE_SECRET_KEY || 'sk_test_placeholder');

// Security middleware
app.use(helmet());
app.use(cors({
  origin: process.env.ALLOWED_ORIGINS
    ? process.env.ALLOWED_ORIGINS.split(',').map(o => o.trim())
    : ['http://localhost:5000'],
  credentials: true,
}));

// Rate limiting
const apiLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 100,
  standardHeaders: true,
  legacyHeaders: false,
});
const trackLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 60,
  standardHeaders: true,
  legacyHeaders: false,
});
app.use('/api/', apiLimiter);

app.use(express.json({ limit: '1mb' }));

// Admin API key middleware - all analytics routes require authentication
function requireAdminKey(req, res, next) {
  const adminKey = process.env.ADMIN_API_KEY;
  if (!adminKey) {
    return res.status(503).json({ error: 'Admin access not configured' });
  }
  const provided = req.headers['x-admin-key'] || req.headers.authorization?.replace('Bearer ', '');
  if (!provided || provided !== adminKey) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  next();
}

// In-memory analytics store (use database in production)
const analytics = {
  revenue: {
    total: 0,
    monthly: {},
    byService: {},
  },
  subscriptions: {
    active: 0,
    churned: 0,
    mrr: 0,
  },
  customers: {
    total: 0,
    new: 0,
    ltv: 0,
  },
};

// ============================================================================
// REVENUE TRACKING
// ============================================================================

app.post('/api/analytics/revenue/track', requireAdminKey, trackLimiter, async (req, res) => {
  try {
    const { amount, service, customerId } = req.body;

    if (typeof amount !== 'number' || amount < 0 || amount > 1_000_000) {
      return res.status(400).json({ error: 'Invalid amount' });
    }
    if (!service || typeof service !== 'string' || service.length > 100) {
      return res.status(400).json({ error: 'Invalid service name' });
    }

    analytics.revenue.total += amount;

    const month = new Date().toISOString().slice(0, 7);
    analytics.revenue.monthly[month] = (analytics.revenue.monthly[month] || 0) + amount;
    analytics.revenue.byService[service] = (analytics.revenue.byService[service] || 0) + amount;

    res.json({
      success: true,
      message: 'Revenue tracked successfully',
      newTotal: analytics.revenue.total,
    });
  } catch (error) {
    console.error('Revenue track error');
    res.status(500).json({ error: 'Internal server error' });
  }
});

// ============================================================================
// METRICS DASHBOARD
// ============================================================================

app.get('/api/analytics/dashboard', requireAdminKey, async (req, res) => {
  try {
    const currentMonth = new Date().toISOString().slice(0, 7);
    const lastMonth = new Date(new Date().setMonth(new Date().getMonth() - 1)).toISOString().slice(0, 7);

    const currentMRR = analytics.revenue.monthly[currentMonth] || 0;
    const lastMRR = analytics.revenue.monthly[lastMonth] || 0;
    const growth = lastMRR > 0 ? ((currentMRR - lastMRR) / lastMRR * 100).toFixed(2) : 0;

    res.json({
      revenue: {
        total: analytics.revenue.total,
        mrr: currentMRR,
        growth: `${growth}%`,
        byService: analytics.revenue.byService,
      },
      subscriptions: {
        active: analytics.subscriptions.active,
        churned: analytics.subscriptions.churned,
        mrr: analytics.subscriptions.mrr,
        churnRate: analytics.subscriptions.active > 0
          ? (analytics.subscriptions.churned / analytics.subscriptions.active * 100).toFixed(2) + '%'
          : '0%',
      },
      customers: {
        total: analytics.customers.total,
        new: analytics.customers.new,
        ltv: analytics.customers.ltv,
      },
    });
  } catch (error) {
    console.error('Dashboard error');
    res.status(500).json({ error: 'Internal server error' });
  }
});

// ============================================================================
// STRIPE INTEGRATION
// ============================================================================

app.get('/api/analytics/stripe/revenue', requireAdminKey, async (req, res) => {
  try {
    const { startDate, endDate } = req.query;

    const gte = startDate
      ? Math.floor(new Date(String(startDate)).getTime() / 1000)
      : Math.floor((Date.now() - 30 * 24 * 60 * 60 * 1000) / 1000);
    const lte = endDate
      ? Math.floor(new Date(String(endDate)).getTime() / 1000)
      : Math.floor(Date.now() / 1000);

    if (isNaN(gte) || isNaN(lte) || gte > lte) {
      return res.status(400).json({ error: 'Invalid date range' });
    }

    const charges = await stripe.charges.list({ created: { gte, lte }, limit: 100 });

    const totalRevenue = charges.data
      .filter(charge => charge.paid)
      .reduce((sum, charge) => sum + charge.amount, 0) / 100;

    res.json({
      totalRevenue,
      chargeCount: charges.data.length,
      charges: charges.data.map(c => ({
        id: c.id,
        amount: c.amount / 100,
        currency: c.currency,
        created: new Date(c.created * 1000).toISOString(),
        customer: c.customer,
      })),
    });
  } catch (error) {
    console.error('Stripe revenue error');
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.get('/api/analytics/stripe/subscriptions', requireAdminKey, async (req, res) => {
  try {
    const subscriptions = await stripe.subscriptions.list({ status: 'active', limit: 100 });

    const mrr = subscriptions.data.reduce((sum, sub) => {
      return sum + (sub.items.data[0]?.price?.unit_amount || 0) / 100;
    }, 0);

    res.json({
      activeSubscriptions: subscriptions.data.length,
      mrr,
      arr: mrr * 12,
      subscriptions: subscriptions.data.map(s => ({
        id: s.id,
        customer: s.customer,
        status: s.status,
        amount: (s.items.data[0]?.price?.unit_amount || 0) / 100,
        interval: s.items.data[0]?.price?.recurring?.interval,
        created: new Date(s.created * 1000).toISOString(),
      })),
    });
  } catch (error) {
    console.error('Stripe subscriptions error');
    res.status(500).json({ error: 'Internal server error' });
  }
});

// ============================================================================
// OPTIMIZATION RECOMMENDATIONS
// ============================================================================

app.get('/api/analytics/optimize', requireAdminKey, async (req, res) => {
  try {
    const recommendations = [];

    const churnRate = analytics.subscriptions.active > 0
      ? (analytics.subscriptions.churned / analytics.subscriptions.active * 100)
      : 0;

    if (churnRate > 5) {
      recommendations.push({
        category: 'Retention',
        priority: 'high',
        issue: `High churn rate: ${churnRate.toFixed(2)}%`,
        recommendation: 'Implement customer feedback surveys and improve onboarding',
        potentialImpact: 'Reduce churn by 50% could increase MRR by $' + (analytics.subscriptions.mrr * 0.05).toFixed(2),
      });
    }

    const services = Object.keys(analytics.revenue.byService);
    if (services.length > 0) {
      const topService = services.reduce((a, b) =>
        analytics.revenue.byService[a] > analytics.revenue.byService[b] ? a : b
      );
      const topServiceRevenue = analytics.revenue.byService[topService];
      const concentration = (topServiceRevenue / analytics.revenue.total * 100);

      if (concentration > 70) {
        recommendations.push({
          category: 'Diversification',
          priority: 'medium',
          issue: `${concentration.toFixed(0)}% of revenue from ${topService}`,
          recommendation: 'Invest in marketing for underperforming services',
          potentialImpact: 'Diversify revenue streams to reduce risk',
        });
      }
    }

    const currentMonth = new Date().toISOString().slice(0, 7);
    const lastMonth = new Date(new Date().setMonth(new Date().getMonth() - 1)).toISOString().slice(0, 7);
    const growth = analytics.revenue.monthly[lastMonth] > 0
      ? ((analytics.revenue.monthly[currentMonth] - analytics.revenue.monthly[lastMonth]) / analytics.revenue.monthly[lastMonth] * 100)
      : 0;

    if (growth < 10) {
      recommendations.push({
        category: 'Growth',
        priority: 'high',
        issue: `Low growth rate: ${growth.toFixed(2)}%`,
        recommendation: 'Launch targeted marketing campaigns and referral programs',
        potentialImpact: 'Increase growth to 15% monthly could add $' + (analytics.subscriptions.mrr * 0.15).toFixed(2) + ' MRR',
      });
    }

    res.json({
      recommendations,
      summary: {
        totalRecommendations: recommendations.length,
        highPriority: recommendations.filter(r => r.priority === 'high').length,
        potentialMonthlyImpact: '$' + recommendations.reduce((sum, r) => {
          const match = r.potentialImpact.match(/\$(\d+\.?\d*)/);
          return sum + (match ? parseFloat(match[1]) : 0);
        }, 0).toFixed(2),
      },
    });
  } catch (error) {
    console.error('Optimize error');
    res.status(500).json({ error: 'Internal server error' });
  }
});

// ============================================================================
// HEALTH & STATUS
// ============================================================================

app.get('/health', (_req, res) => {
  res.json({ ok: true });
});

app.get('/api/status', requireAdminKey, (_req, res) => {
  res.json({
    service: 'SFS Revenue Analytics',
    version: '1.0.0',
    status: 'operational',
    uptime: process.uptime(),
  });
});

// Global error handler
app.use((err, _req, res, _next) => {
  console.error('Unhandled error:', err.message || 'Unknown error');
  res.status(err.status || 500).json({ error: 'Internal server error' });
});

app.listen(PORT, '0.0.0.0', () => {
  console.log(`SFS Revenue Analytics running on port ${PORT}`);
});
