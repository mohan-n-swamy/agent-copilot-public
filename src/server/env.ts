// Loads .env before any other module evaluates. Must stay the FIRST import
// in index.ts: ES imports hoist above statements, so a dotenv.config() call
// in index.ts runs AFTER imported modules (e.g. middleware/auth.ts reads
// JWT_SECRET at module load and hard-fails without it).
import dotenv from 'dotenv';

dotenv.config();
