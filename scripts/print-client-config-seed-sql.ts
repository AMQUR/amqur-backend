/**
 * Prints the idempotent seed SQL for the built-in Dial directory / feed map
 * (the block between BEGIN/END DIAL SEED in migration 20261210100000_client_config).
 * Read-only: touches no database.
 */
import { buildDialSeedSql } from '../src/client-config/dial-defaults';

process.stdout.write(buildDialSeedSql() + '\n');
