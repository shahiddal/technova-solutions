const express = require("express");

const { login, logout, me, dashboard } = require("../controllers/adminController");
const {
  listEnquiries,
  getEnquiry,
  updateEnquiryStatus,
  deleteEnquiry,
} = require("../controllers/adminEnquiryController");
const {
  listServices,
  createService,
  getService,
  updateService,
  setPublished,
} = require("../controllers/adminServiceController");
const requireAdmin = require("../middleware/requireAdmin");
const adminProxy = require("../middleware/adminProxy");

const router = express.Router();

// Admin responses are per-user; never let a browser or proxy cache them
router.use((req, res, next) => {
  res.set("Cache-Control", "no-store");
  next();
});

// Must come through the Vercel proxy in production; sets req.clientIp
router.use(adminProxy);

router.post("/login", login);
router.post("/logout", logout);

// Everything below needs a logged-in admin
router.get("/me", requireAdmin, me);
router.get("/dashboard", requireAdmin, dashboard);

router.get("/enquiries", requireAdmin, listEnquiries);
router.get("/enquiries/:id", requireAdmin, getEnquiry);
router.patch("/enquiries/:id", requireAdmin, updateEnquiryStatus);
router.delete("/enquiries/:id", requireAdmin, deleteEnquiry);

// Services: no DELETE on purpose (hide with publish: false; slugs are referenced elsewhere)
router.get("/services", requireAdmin, listServices);
router.post("/services", requireAdmin, createService);
router.get("/services/:id", requireAdmin, getService);
router.patch("/services/:id", requireAdmin, updateService);
router.patch("/services/:id/publish", requireAdmin, setPublished);

module.exports = router;
