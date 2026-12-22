import { CAPACITY_ENGINE_SETTING, loadCapacityV2Config, resetCapacityV2ConfigForTests } from '../configs/capacity-v2.config';
import { CapacityOutcomeUnknownError, type CapacityReservationGateway } from '../integrations/capacity-reservation.client';
import { CustomerPlansService } from './customer-plans.service';

type EngineFields = (communityId: string) => Promise<Record<string, unknown>>;

function serviceWith(route: () => Promise<unknown>): { fields: EngineFields; calls: string[] } {
  const calls: string[] = [];
  const gateway = {
    resolveEngine: async ({ communityId }: { communityId: string }) => {
      calls.push(communityId);
      return route();
    },
  } as unknown as CapacityReservationGateway;
  const service = new CustomerPlansService({} as never, {} as never, {} as never, {} as never, {} as never, () => gateway);
  const fields = (service as unknown as { engineFields: EngineFields }).engineFields.bind(service);
  return { fields, calls };
}

function useSetting(engine: string) {
  resetCapacityV2ConfigForTests({ ...loadCapacityV2Config({ STAGE: 'dev' }), engine: engine as never });
}

afterEach(() => resetCapacityV2ConfigForTests());

describe('Phase 6 scoped engine routing for new plans (P6-T25, P6-T26)', () => {
  it('pins v2 with the activation scope and version Availability answered', async () => {
    useSetting(CAPACITY_ENGINE_SETTING.SCOPED);
    const { fields, calls } = serviceWith(async () => ({ engine: 'v2', scopeId: 'scope-1', state: 'authoritative', activationVersion: 7 }));
    await expect(fields('community-1')).resolves.toEqual({ capacityEngine: 'v2', capacityActivationScopeId: 'scope-1', capacityActivationVersion: 7 });
    expect(calls).toEqual(['community-1']);
  });

  it('keeps legacy plans unmarked when the community is still legacy', async () => {
    useSetting(CAPACITY_ENGINE_SETTING.SCOPED);
    await expect(serviceWith(async () => ({ engine: 'legacy' })).fields('community-1')).resolves.toEqual({});
  });

  it('refuses the sale while the scope is closed instead of falling back to legacy', async () => {
    useSetting(CAPACITY_ENGINE_SETTING.SCOPED);
    await expect(serviceWith(async () => ({ engine: 'closed', state: 'migrationPending' })).fields('community-1')).rejects.toMatchObject({
      code: 'CAPACITY_SALES_CLOSED',
      statusCode: 409,
    });
  });

  it('surfaces a routing outage as a dependency error, never a legacy fallback', async () => {
    useSetting(CAPACITY_ENGINE_SETTING.SCOPED);
    const outage = serviceWith(async () => {
      throw new CapacityOutcomeUnknownError('resolveEngine');
    });
    await expect(outage.fields('community-1')).rejects.toBeInstanceOf(CapacityOutcomeUnknownError);
  });

  it('does not consult Availability in fixed legacy mode', async () => {
    useSetting(CAPACITY_ENGINE_SETTING.LEGACY);
    const { fields, calls } = serviceWith(async () => ({ engine: 'v2' }));
    await expect(fields('community-1')).resolves.toEqual({});
    expect(calls).toEqual([]);
  });

  it('accepts scoped on production stages because the registry, not the flag, gates sales', () => {
    expect(loadCapacityV2Config({ STAGE: 'prod', CAPACITY_ENGINE: 'scoped' }).engine).toBe('scoped');
    expect(() => loadCapacityV2Config({ STAGE: 'prod', CAPACITY_ENGINE: 'v2' })).toThrow('not permitted on production');
  });
});
