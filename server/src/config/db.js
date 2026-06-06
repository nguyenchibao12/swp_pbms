import dotenv from 'dotenv';
import path from 'path';
import { fileURLToPath } from 'url';
import { Sequelize } from 'sequelize';

dotenv.config();

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const dialect = process.env.DB_DIALECT || 'mysql';

const defineOptions = {
  underscored: true,
  timestamps: true,
  createdAt: 'created_at',
  updatedAt: 'updated_at',
};

const sequelize =
  dialect === 'sqlite'
    ? new Sequelize({
        dialect: 'sqlite',
        storage:
          process.env.SQLITE_STORAGE ||
          path.join(__dirname, '../../data/pbms-demo.sqlite'),
        logging: process.env.NODE_ENV === 'development' ? console.log : false,
        define: defineOptions,
      })
    : new Sequelize(process.env.DB_NAME, process.env.DB_USER, process.env.DB_PASSWORD, {
        host: process.env.DB_HOST,
        port: Number(process.env.DB_PORT) || 3306,
        dialect: 'mysql',
        logging: process.env.NODE_ENV === 'development' ? console.log : false,
        define: defineOptions,
      });

export const isDemoMode = () => dialect === 'sqlite';
export default sequelize;
