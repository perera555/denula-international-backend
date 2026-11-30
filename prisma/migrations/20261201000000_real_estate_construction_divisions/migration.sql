-- Two new business divisions: Real Estate (develop and sell estates) and
-- Road & Building Construction (government contracts, roads, buildings).
ALTER TYPE "Division" ADD VALUE IF NOT EXISTS 'REAL_ESTATE';
ALTER TYPE "Division" ADD VALUE IF NOT EXISTS 'CONSTRUCTION';
