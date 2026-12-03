const express = require("express");

const { login, logout, me, dashboard } = require("../controllers/adminController");
const requireAdmin = require("../middleware/requireAdmin");
const adminProxy = require("../middleware/adminProxy");
const createRateLimiter = require("../middleware/rateLimit");
const { createBootstrapHandler } = require("../controllers/adminBootstrapController");

const router = express.Router();

// TEMPORARY one-time production admin bootstrap. Exists only when both secrets are set:
// ADMIN_PROXY_SECRET (so it is reachable only through the Vercel proxy) and
// ADMIN_BOOTSTRAP_SECRET. Otherwise /api/admin/bootstrap is a plain 404.
const BOOTSTRAP_SECRET = process.env.ADMIN_BOOTSTRAP_SECRET;
const bootstrapEnabled = Boolean(
  BOOTSTRAP_SECRET && BOOTSTRAP_SECRET.length >= 32 && process.env.ADMIN_PROXY_SECRET
);

if (BOOTSTRAP_SECRET && !bootstrapEnabled) {
  console.log("Admin bootstrap is off (needs ADMIN_PROXY_SECRET and a 32+ character ADMIN_BOOTSTRAP_SECRET)");
}
if (bootstrapEnabled) {
  console.log("Admin bootstrap endpoint is ON; remove it and ADMIN_BOOTSTRAP_SECRET after first use");
}

// Admin responses are per-user; never let a browser or proxy cache them
router.use((req, res, next) => {
  res.set("Cache-Control", "no-store");
  next();
});

// Must come through the Vercel proxy in production; sets req.clientIp
router.use(adminProxy);

router.post("/login", login);
router.post("/logout", logout);

if (bootstrapEnabled) {
  const WINDOW_MS = 15 * 60 * 1000;
  router.post(
    "/bootstrap",
    // Per visitor (the IP Vercel reports), plus a cap across everyone
    createRateLimiter({ windowMs: WINDOW_MS, max: 5, key: (req) => req.clientIp }),
    createRateLimiter({ windowMs: WINDOW_MS, max: 20, key: () => "all" }),
    createBootstrapHandler({ secret: BOOTSTRAP_SECRET })
  );
}

// Everything below needs a logged-in admin
router.get("/me", requireAdmin, me);
router.get("/dashboard", requireAdmin, dashboard);

module.exports = router;
