import { Router } from "express";
import { AdminController } from "./admin.controller";
import { HolidayController } from "./holiday.controller";
import { WorkingDayController } from "./workingDay.controller";
import { authenticateJWT, authorizeRole, authorizeSuperAdmin } from "../../middlewares/auth.middleware";
import { uploadFile } from "../../middlewares/upload.middleware";
import { UserRole } from "@hr-portal/database";

const router = Router();

router.use(authenticateJWT);
router.use(authorizeRole([UserRole.ADMIN])); // Only admin users can upload employee data

router.post(
  "/bulk-upload",
  uploadFile.single("file"),
  AdminController.bulkUploadUsers,
);
router.post(
  "/bulk-upload-shifts",
  uploadFile.single("file"),
  AdminController.bulkUploadShifts,
);
router.post(
  "/bulk-upload-master",
  uploadFile.single("file"),
  AdminController.bulkUploadMaster,
);
router.get("/bulk-upload/status/:jobId", AdminController.getUploadStatus);
router.post("/bulk-upload/:jobId/cancel", AdminController.cancelUpload);
router.get("/bulk-upload/download/:jobId", AdminController.downloadUploadFile);
router.get("/bulk-upload/history", AdminController.getUploadHistory);
router.get("/employee-shifts", AdminController.getEmployeeShifts);
router.get("/email-logs", AdminController.listEmailLogs);
router.get("/email-logs/:emailLogId", AdminController.getEmailLog);
router.post("/email-logs/:emailLogId/retry", AdminController.retryEmailLog);
router.get("/logs", AdminController.getLogs);

// Holiday Routes
router.get("/holidays", HolidayController.getAllHolidays);
router.post("/holidays", HolidayController.createHoliday);
router.put("/holidays/:id", HolidayController.updateHoliday);
router.delete("/holidays/:id", HolidayController.deleteHoliday);

// Working Day Routes (off days that become working days). Superadmin only.
router.get("/working-days", authorizeSuperAdmin, WorkingDayController.list);
router.get("/working-days/options", authorizeSuperAdmin, WorkingDayController.options);
router.post("/working-days/preview", authorizeSuperAdmin, WorkingDayController.preview);
router.post("/working-days", authorizeSuperAdmin, WorkingDayController.create);
router.put("/working-days/:id", authorizeSuperAdmin, WorkingDayController.update);
router.delete("/working-days/:id", authorizeSuperAdmin, WorkingDayController.remove);

export default router;
