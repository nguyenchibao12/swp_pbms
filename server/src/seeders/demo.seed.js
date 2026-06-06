import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import dotenv from 'dotenv';
import bcrypt from 'bcryptjs';
import sequelize, { isDemoMode } from '../config/db.js';
import {
  Role,
  UserAccount,
  Floor,
  VehicleType,
  Zone,
  ParkingSlot,
  Gate,
  PricingRule,
} from '../models/index.js';
import { ROLES } from '../middleware/rbac.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.join(__dirname, '../../.env.demo') });

const resetIfRequested = () => {
  if (!process.argv.includes('--reset')) return;
  const storage = path.resolve(
    process.cwd(),
    process.env.SQLITE_STORAGE || './data/pbms-demo.sqlite'
  );
  if (fs.existsSync(storage)) {
    fs.unlinkSync(storage);
    console.log('Removed demo database:', storage);
  }
};

const seedAccounts = async () => {
  const roles = [ROLES.ADMIN, ROLES.MANAGER, ROLES.STAFF, ROLES.USER];
  for (const roleName of roles) {
    await Role.findOrCreate({ where: { role_name: roleName }, defaults: { role_name: roleName } });
  }

  const roleMap = {};
  for (const name of roles) {
    roleMap[name] = await Role.findOne({ where: { role_name: name } });
  }

  const accounts = [
    { username: 'admin', password: 'admin123', full_name: 'System Administrator', email: 'admin@pbms.local', role_id: roleMap[ROLES.ADMIN].role_id },
    { username: 'manager', password: 'manager123', full_name: 'Building Manager', email: 'manager@pbms.local', role_id: roleMap[ROLES.MANAGER].role_id },
    { username: 'staff', password: 'staff123', full_name: 'Gate Staff', email: 'staff@pbms.local', role_id: roleMap[ROLES.STAFF].role_id },
    { username: 'user', password: 'user123', full_name: 'Demo Customer', email: 'user@pbms.local', role_id: roleMap[ROLES.USER].role_id },
  ];

  for (const acc of accounts) {
    const existing = await UserAccount.unscoped().findOne({ where: { username: acc.username } });
    if (!existing) {
      await UserAccount.create({
        username: acc.username,
        password_hash: await bcrypt.hash(acc.password, 10),
        full_name: acc.full_name,
        email: acc.email,
        role_id: acc.role_id,
        is_active: true,
      });
      console.log(`Account: ${acc.username} / ${acc.password}`);
    }
  }
};

const seedDemoParking = async () => {
  const [floor] = await Floor.findOrCreate({
    where: { floor_code: 'B1' },
    defaults: { floor_code: 'B1', floor_level: -1, label: 'Basement 1 (Demo)' },
  });

  const [carType] = await VehicleType.findOrCreate({
    where: { type_code: 'CAR' },
    defaults: { type_code: 'CAR', type_name: 'Car' },
  });

  const [zone] = await Zone.findOrCreate({
    where: { floor_id: floor.floor_id, zone_code: 'A' },
    defaults: {
      floor_id: floor.floor_id,
      vehicle_type_id: carType.vehicle_type_id,
      zone_code: 'A',
      label: 'Zone A — Cars',
      total_slots: 8,
    },
  });

  for (let i = 1; i <= 8; i += 1) {
    const slotCode = `A${String(i).padStart(2, '0')}`;
    await ParkingSlot.findOrCreate({
      where: { zone_id: zone.zone_id, slot_code: slotCode },
      defaults: {
        zone_id: zone.zone_id,
        slot_code: slotCode,
        status: 'available',
        slot_type: 'standard',
        distance_to_gate: i * 5,
      },
    });
  }

  await Gate.findOrCreate({
    where: { floor_id: floor.floor_id, gate_code: 'IN-1' },
    defaults: {
      floor_id: floor.floor_id,
      gate_code: 'IN-1',
      direction: 'in',
      is_active: true,
    },
  });

  await Gate.findOrCreate({
    where: { floor_id: floor.floor_id, gate_code: 'OUT-1' },
    defaults: {
      floor_id: floor.floor_id,
      gate_code: 'OUT-1',
      direction: 'out',
      is_active: true,
    },
  });

  const effectiveFrom = new Date('2020-01-01');
  await PricingRule.findOrCreate({
    where: { vehicle_type_id: carType.vehicle_type_id, unit: 60 },
    defaults: {
      vehicle_type_id: carType.vehicle_type_id,
      unit: 60,
      base_rate: 10000,
      effective_from: effectiveFrom,
      effective_to: null,
    },
  });

  console.log('Demo parking ready: Floor B1, 8 slots, gates IN-1 / OUT-1, 10,000₫/hour');
};

const seed = async () => {
  if (!isDemoMode()) {
    console.error('demo.seed.js requires DB_DIALECT=sqlite (.env.demo)');
    process.exit(1);
  }

  try {
    resetIfRequested();
    const storageDir = path.dirname(
      path.resolve(process.cwd(), process.env.SQLITE_STORAGE || './data/pbms-demo.sqlite')
    );
    fs.mkdirSync(storageDir, { recursive: true });

    await sequelize.authenticate();
    await sequelize.sync();

    await seedAccounts();
    await seedDemoParking();

    console.log('\nDemo seed completed. Run: npm run dev:demo (from project root)');
    process.exit(0);
  } catch (err) {
    console.error('Demo seed failed:', err);
    process.exit(1);
  }
};

seed();
