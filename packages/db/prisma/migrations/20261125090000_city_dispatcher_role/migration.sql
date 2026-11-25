-- City dispatcher: an ops login that sees only Driver assignment, for the cities it is given.
ALTER TYPE "AdminRole" ADD VALUE IF NOT EXISTS 'DISPATCHER';
