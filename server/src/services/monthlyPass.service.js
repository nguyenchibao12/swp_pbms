import { Op } from 'sequelize';
import sequelize from '../config/db.js';
import {
  MonthlyPass,
  Payment,
  Zone,
  Floor,
  VehicleType,
  Gate,
  ParkingSession,
} from '../models/index.js';
import { AppError } from '../utils/helpers.js';
import { generateQrToken } from '../utils/qr.js';
import { suggestSlot, lockSlotOccupied } from '../utils/slotSuggest.js';
import {
  createPayOSPaymentLink,
  generateOrderCode,
  isMockPaymentMode,
} from './payos.client.js';
import { getSession } from './session.service.js';
import { isWithinPassWindow, normalizeTimeInput } from '../utils/passWindow.js';
import { logSuggestion } from './aiLog.service.js';
import { recordWrongFloorIncident, recordIncident } from './incident.service.js';

const passIncludes = [
  { association: 'floor' },
  { association: 'vehicleType' },
  { association: 'user', attributes: ['user_id', 'full_name', 'username'] },
  { association: 'payments' },
];

export const getMonthlyPassPrice = () => Number(process.env.MONTHLY_PASS_PRICE || 500000);

const normalizePlate = (plate) => plate.trim().toUpperCase();

export const getPass = async (id) => {
  const pass = await MonthlyPass.findByPk(id, { include: passIncludes });
  if (!pass) throw new AppError('Monthly pass not found', 404, 'NOT_FOUND');
  return pass;
};

export const listUserPasses = async (userId) =>
  MonthlyPass.findAll({
    where: { user_id: userId },
    include: passIncludes,
    order: [['created_at', 'DESC']],
  });

export const getPassCapacity = async (floorId, vehicleTypeId) => {
  const zones = await Zone.findAll({
    where: { floor_id: floorId, vehicle_type_id: vehicleTypeId },
  });
  return zones.reduce((sum, z) => sum + z.total_slots, 0);
};

export const countPassCapacityUsage = async (floorId, vehicleTypeId) => {
  const today = new Date().toISOString().slice(0, 10);
  return MonthlyPass.count({
    where: {
      floor_id: floorId,
      vehicle_type_id: vehicleTypeId,
      status: { [Op.in]: ['pending', 'active'] },
      start_date: { [Op.lte]: today },
      end_date: { [Op.gte]: today },
    },
  });
};

export const findActivePassByPlate = async (plateNumber, floorId = null) => {
  const today = new Date().toISOString().slice(0, 10);
  const where = {
    plate_number: normalizePlate(plateNumber),
    status: 'active',
    start_date: { [Op.lte]: today },
    end_date: { [Op.gte]: today },
  };
  if (floorId) where.floor_id = floorId;
  return MonthlyPass.findOne({ where, include: passIncludes });
};

export const purchaseMonthlyPass = async (userId, data) => {
  const plateNumber = normalizePlate(data.plateNumber);
  const startDate = data.startDate;
  const endDate = data.endDate;

  if (new Date(endDate) < new Date(startDate)) {
    throw new AppError('endDate must be on or after startDate', 400, 'VALIDATION_ERROR');
  }

  const floor = await Floor.findByPk(data.floorId);
  if (!floor) throw new AppError('Floor not found', 404, 'NOT_FOUND');

  const vehicleType = await VehicleType.findByPk(data.vehicleTypeId);
  if (!vehicleType) throw new AppError('Vehicle type not found', 404, 'NOT_FOUND');

  const capacity = await getPassCapacity(data.floorId, data.vehicleTypeId);
  if (capacity <= 0) {
    throw new AppError('No pass capacity configured for this floor and vehicle type', 409, 'CONFLICT');
  }

  const used = await countPassCapacityUsage(data.floorId, data.vehicleTypeId);
  if (used >= capacity) {
    throw new AppError('Monthly pass capacity full for this floor', 409, 'CONFLICT');
  }

  const existingActive = await findActivePassByPlate(plateNumber, data.floorId);
  if (existingActive) {
    throw new AppError('An active pass already exists for this plate on this floor', 409, 'CONFLICT');
  }

  const price = getMonthlyPassPrice();
  const pass = await MonthlyPass.create({
    user_id: userId,
    vehicle_type_id: data.vehicleTypeId,
    floor_id: data.floorId,
    plate_number: plateNumber,
    valid_from_time: normalizeTimeInput(data.validFromTime || '06:00'),
    valid_to_time: normalizeTimeInput(data.validToTime || '22:00'),
    start_date: startDate,
    end_date: endDate,
    status: 'pending',
  });

  const orderCode = generateOrderCode();
  const payosResult = await createPayOSPaymentLink({
    orderCode,
    amount: price,
    description: `Pass ${plateNumber}`,
  });

  const payment = await Payment.create({
    pass_id: pass.pass_id,
    order_code: orderCode,
    amount: price,
    status: 'pending',
    method: 'payos',
    gateway_transaction_id: payosResult.paymentLinkId ? String(payosResult.paymentLinkId) : null,
    gateway_response: JSON.stringify(payosResult),
  });

  return {
    pass: await getPass(pass.pass_id),
    payment,
    price,
    checkoutUrl: payosResult.checkoutUrl,
    mockMode: isMockPaymentMode(),
    capacity: { total: capacity, used: used + 1 },
  };
};

export const activatePassAfterPayment = async (payment) => {
  if (payment.status === 'success') {
    return { pass: await getPass(payment.pass_id), payment, activated: true, alreadyProcessed: true };
  }

  const pass = await MonthlyPass.findByPk(payment.pass_id);
  if (!pass) throw new AppError('Monthly pass not found', 404, 'NOT_FOUND');
  if (pass.status !== 'pending') {
    throw new AppError(`Pass is not pending (current: ${pass.status})`, 409, 'CONFLICT');
  }

  await sequelize.transaction(async (transaction) => {
    await pass.update({ status: 'active' }, { transaction });
    await payment.update({ status: 'success', paid_at: new Date() }, { transaction });
  });

  return { pass: await getPass(pass.pass_id), payment: await payment.reload(), activated: true };
};

export const cancelPassOnPaymentFail = async (passId) => {
  const pass = await MonthlyPass.findByPk(passId);
  if (!pass || pass.status !== 'pending') return pass;
  await pass.update({ status: 'cancelled' });
  return pass;
};

export const checkinWithPass = async (staffUserId, data) => {
  const plateNumber = normalizePlate(data.plateNumber);
  const pass = await findActivePassByPlate(plateNumber, data.floorId);

  if (!pass) {
    throw new AppError('No active monthly pass found for this plate', 404, 'NOT_FOUND');
  }

  const now = new Date();
  if (!isWithinPassWindow(pass, now)) {
    throw new AppError(
      'Outside pass hours — use walk-in check-in instead',
      409,
      'CONFLICT'
    );
  }

  const gate = await Gate.findByPk(data.gateId);
  if (!gate || !gate.is_active) {
    throw new AppError('Gate not found or inactive', 404, 'NOT_FOUND');
  }
  if (gate.direction !== 'in') {
    throw new AppError('Check-in must use an IN gate', 400, 'VALIDATION_ERROR');
  }
  if (gate.floor_id !== pass.floor_id) {
    await recordWrongFloorIncident({
      gateFloorId: gate.floor_id,
      expectedFloorId: pass.floor_id,
      passId: pass.pass_id,
      userId: pass.user_id,
    });
    throw new AppError('Wrong floor — gate floor does not match pass floor', 403, 'FORBIDDEN');
  }

  const activeSession = await ParkingSession.findOne({
    where: { plate_number: plateNumber, status: 'active' },
  });
  if (activeSession) {
    await recordIncident({
      type: 'duplicate_session',
      description: `Plate ${plateNumber} already has active session ${activeSession.session_id}`,
      passId: pass.pass_id,
      userId: pass.user_id,
      sessionId: activeSession.session_id,
    });
    throw new AppError('Vehicle already has an active session', 409, 'CONFLICT');
  }

  const { slot: suggestedSlot, meta: suggestMeta } = await suggestSlot({
    floorId: pass.floor_id,
    vehicleTypeId: pass.vehicle_type_id,
  });

  const qrToken = generateQrToken();
  const session = await sequelize.transaction(async (transaction) => {
    await lockSlotOccupied(suggestedSlot.slot_id, transaction);
    return ParkingSession.create(
      {
        user_id: pass.user_id,
        pass_id: pass.pass_id,
        gate_id: data.gateId,
        slot_id: suggestedSlot.slot_id,
        vehicle_type_id: pass.vehicle_type_id,
        plate_number: plateNumber,
        time_in: now,
        qr_token: qrToken,
        check_in_by: staffUserId,
        session_type: 'monthly_pass',
        status: 'active',
      },
      { transaction }
    );
  });

  await logSuggestion({
    ...suggestMeta,
    sessionId: session.session_id,
    context: 'monthly_pass',
  });

  return {
    session: await getSession(session.session_id),
    pass,
    feeAtCheckout: 0,
  };
};

export const expireMonthlyPasses = async () => {
  const today = new Date().toISOString().slice(0, 10);
  const [count] = await MonthlyPass.update(
    { status: 'expired' },
    {
      where: {
        status: 'active',
        end_date: { [Op.lt]: today },
      },
    }
  );
  return count;
};

export const simulatePassPayment = async (userId, passId) => {
  if (!isMockPaymentMode()) {
    throw new AppError('Simulate only available in mock mode', 403, 'FORBIDDEN');
  }

  const pass = await getPass(passId);
  if (pass.user_id !== userId) {
    throw new AppError('Not your pass', 403, 'FORBIDDEN');
  }

  const payment = await Payment.findOne({
    where: { pass_id: passId, status: 'pending' },
  });
  if (!payment) throw new AppError('No pending payment', 404, 'NOT_FOUND');

  await payment.update({
    gateway_response: JSON.stringify({ mock: true, simulatedBy: userId }),
    gateway_transaction_id: payment.gateway_transaction_id || `mock-${payment.order_code}`,
  });

  return activatePassAfterPayment(payment);
};
