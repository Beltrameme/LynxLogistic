require('dotenv').config();
const db = require('../config/database');

(async () => {
  try {
    await db.runMigration();
    console.log('Migración OK');
    process.exit(0);
  } catch (e) {
    console.error('Migración fallida:', e);
    process.exit(1);
  }
})();