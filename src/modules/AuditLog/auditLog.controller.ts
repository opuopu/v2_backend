import AppError from '../../errors/AppError';
import catchAsync from '../../utils/catchAsync';
import * as Service from './auditLog.service';
import { listAuditQuerySchema } from './auditLog.validation';

const list = catchAsync(async (req, res) => {
  if (!req.actor) throw new AppError(401, 'You are not logged in');
  const query = listAuditQuerySchema.parse(req.query);
  const { data, nextCursor, limit } = await Service.listAuditLog(req.actor, query);
  res.status(200).json({
    success: true,
    message: 'Audit log found',
    data,
    meta: { limit, nextCursor },
  });
});

export const AuditLogController = { list };
