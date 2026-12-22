import { CapacityActivationService } from '../services/capacity-activation.service';
import { LegacyMigrationService } from '../services/legacy-migration.service';
import { internal } from './capacity-internal';

/*
 * Phase 6 activation registry and legacy obligation migration. IAM-invoked
 * operator tools with no HTTP route. Nothing here activates a scope or writes
 * migrated capacity unless the stage allowlists, gates and second-operator
 * approval all pass server-side.
 */

let activation: CapacityActivationService | undefined;
let migration: LegacyMigrationService | undefined;

function activationService(): CapacityActivationService {
  activation ??= new CapacityActivationService();
  return activation;
}

function migrationService(): LegacyMigrationService {
  migration ??= new LegacyMigrationService();
  return migration;
}

export const createCapacityActivationScope = internal('createCapacityActivationScope', (input) => activationService().createScope(input));

export const transitionCapacityActivationScope = internal('transitionCapacityActivationScope', (input) => activationService().transition(input));

export const verifyCapacityActivationScope = internal('verifyCapacityActivationScope', (input) => activationService().verify(input));

export const getCapacityActivationScope = internal<{ scopeId?: unknown }>('getCapacityActivationScope', (input) =>
  activationService().getScope(input.scopeId),
);

export const resolveCapacityEngine = internal('resolveCapacityEngine', (input) => activationService().resolveRoute(input));

export const recordCapacityFreshInitAssessment = internal('recordCapacityFreshInitAssessment', (input) =>
  activationService().recordFreshInitAssessment(input),
);

export const attachCapacityMigration = internal('attachCapacityMigration', (input) => activationService().attachMigration(input));

export const assessLegacyCapacityMigration = internal('assessLegacyCapacityMigration', (input) => migrationService().assess(input));

export const startLegacyCapacityMigration = internal('startLegacyCapacityMigration', (input) => migrationService().start(input));

export const runLegacyCapacityMigration = internal<{ migrationId?: unknown }>('runLegacyCapacityMigration', (input) =>
  migrationService().run({ migrationId: input.migrationId }),
);

export const getLegacyCapacityMigration = internal<{ migrationId?: unknown }>('getLegacyCapacityMigration', (input) =>
  migrationService().getRun(input.migrationId),
);
