import { randomUUID } from "node:crypto";
import compression from "compression";
import cors from "cors";
import express from "express";
import { rateLimit } from "express-rate-limit";
import helmet from "helmet";
import pinoHttp from "pino-http";
import { databaseRateStore } from "./lib/rate-store.js";
import { config } from "./config.js";
import { ApiError } from "./lib/errors.js";
import { logger } from "./lib/logger.js";
import { errorHandler, notFound } from "./middleware/error-handler.js";
import { requireAuth } from "./middleware/auth.js";
import { requireTenant } from "./middleware/tenant.js";
import { authRouter } from "./routes/auth.js";
import { attendanceRouter } from "./routes/attendance.js";
import { academicYearsRouter } from "./routes/academic-years.js";
import { cardsRouter } from "./routes/cards.js";
import { classesRouter } from "./routes/classes.js";
import { devicesRouter } from "./routes/devices.js";
import { gateAttendanceRouter } from "./routes/gate-attendance.js";
import { cardProductionRouter } from "./routes/card-production.js";
import { platformRouter } from "./routes/platform.js";
import { schoolsRouter } from "./routes/schools.js";
import { parentsRouter } from "./routes/parents.js";
import { studentHistoryRouter } from "./routes/student-history.js";
import { studentsRouter } from "./routes/students.js";
import { wasteRouter } from "./routes/waste.js";
import { extracurricularsRouter } from "./routes/extracurriculars.js";
import { libraryDeviceRouter, libraryRouter } from "./routes/library.js";
import { ledDeviceRouter, ledRouter } from "./routes/led.js";
import { dashboardRouter } from "./routes/dashboard.js";
import { cardWriterDeviceRouter, cardWriterRouter } from "./routes/card-writer.js";
import { reportingRouter } from "./routes/reporting.js";
import { monitoringRouter } from "./routes/monitoring.js";
import { collectMetrics } from "./middleware/metrics.js";

/**
 * Conflict-resolution invariant: all Phase 03-05 routers are composed here.
 * Device runtime routes must be mounted before the human tenant boundary.
 */
export function createApp() {
  const app = express();
  app.disable("x-powered-by");
  if (config.TRUST_PROXY_CIDRS) app.set("trust proxy", config.TRUST_PROXY_CIDRS.split(",").map(v => v.trim()));
  else if (process.env.VERCEL === "1") app.set("trust proxy", 1);
  if (config.NODE_ENV === "production" && config.RATE_LIMIT_BACKEND !== "database") throw new Error("Production requires RATE_LIMIT_BACKEND=database");
  app.use(helmet());
  app.use(compression());
  app.use(cors({ origin: config.corsOrigins, credentials: true, exposedHeaders: ["x-parent-vault"] }));
  app.use(express.json({ limit: "10mb" }));
  app.use(express.urlencoded({ limit: "10mb", extended: true }));
  app.use(collectMetrics);
  app.use((req, res, next) => {
    req.requestId = req.header("x-request-id") || randomUUID();
    res.setHeader("x-request-id", req.requestId);
    next();
  });
  app.use(pinoHttp({ logger, serializers: { req: (req) => ({ id: req.id, method: req.method, path: req.url?.split("?")[0] }) }, genReqId: (req) => req.headers["x-request-id"] as string }));
  app.use(rateLimit({
    ...(config.RATE_LIMIT_BACKEND === "database" ? { store: databaseRateStore() } : {}),
    windowMs: config.RATE_LIMIT_WINDOW_MS,
    limit: config.RATE_LIMIT_MAX,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    handler: (_req, _res, next) => next(new ApiError(429, "RATE_LIMITED", "Too many requests"))
  }));

  const health = (_req: express.Request, res: express.Response) =>
    res.json({ success: true, data: { status: "ok" } });
  app.get("/health", health);
  app.get("/api/v1/health", health);

  // Phase 03 public/session endpoints.
  app.use("/api/v1/auth", authRouter);

  // Phase 05 uses two security boundaries in one router. Registration applies
  // human middleware locally; runtime calls authenticate with a device token.
  app.use("/api/v1/devices", devicesRouter);
  app.use("/api/v1/device", gateAttendanceRouter);
  app.use("/api/v1/device/library", libraryDeviceRouter);
  app.use("/api/v1/device/led", ledDeviceRouter);
  app.use("/api/v1/device/card-writer", cardWriterDeviceRouter);
  app.use("/api/v1/parent", parentsRouter);

  app.use("/api/v1/platform/production", cardProductionRouter);
  app.use("/api/v1/platform", platformRouter);

  // Shared human authentication + tenant context for Phase 03-04 resources.
  app.use("/api/v1", requireAuth, requireTenant);

  // Phase 03 core tenant resources.
  app.use("/api/v1/schools", schoolsRouter);
  app.use("/api/v1/classes", classesRouter);

  // Phase 04 academic lifecycle resources. Mount nested history before the
  // student router so a future student catch-all cannot shadow it.
  app.use("/api/v1/academic-years", academicYearsRouter);
  app.use("/api/v1/students/:id/history", studentHistoryRouter);
  app.use("/api/v1/students", studentsRouter);
  app.use("/api/v1/cards", cardsRouter);
  app.use("/api/v1/attendance", attendanceRouter);
  app.use("/api/v1/waste", wasteRouter);
  app.use("/api/v1/extracurriculars", extracurricularsRouter);
  app.use("/api/v1/library", libraryRouter);
  app.use("/api/v1/led", ledRouter);
  app.use("/api/v1/dashboard", dashboardRouter);
  app.use("/api/v1/card-writer", cardWriterRouter);
  app.use("/api/v1/reports", reportingRouter);
  app.use("/api/v1/monitoring", monitoringRouter);
  app.use(notFound);
  app.use(errorHandler);
  return app;
}
