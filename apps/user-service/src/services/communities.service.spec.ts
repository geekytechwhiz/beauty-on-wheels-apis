import { ForbiddenError, LambdaRequest, ValidationError } from '@api-hub/utils';

import { CommunitiesService } from './communities.service';
import { CommunitiesRepository } from '../repositories/communities.repository';
import { CommunityRecord, CustomerProfileRecord } from '../types/records';

function request(overrides: Record<string, unknown> = {}): LambdaRequest {
  const context = {
    userContext: { userId: 'admin-1', roles: ['admin'] },
    ...(overrides.context as object),
  };
  return {
    pathParameters: { userId: 'user-1', ...(overrides.pathParameters as object) },
    params: { userId: 'user-1', ...(overrides.params as object) },
    body: {},
    ...overrides,
    context,
  } as unknown as LambdaRequest;
}

function community(status: 'active' | 'inactive' = 'active'): CommunityRecord {
  return {
    PK: 'COMMUNITY#community-1',
    SK: 'META',
    entityType: 'Community',
    communityId: 'community-1',
    name: 'Kochi Central',
    status,
    GSI1PK: 'COMMUNITY',
    GSI1SK: '2026-01-01T00:00:00.000Z#community-1',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
}

describe('CommunitiesService', () => {
  let communities: jest.Mocked<
    Pick<
      CommunitiesRepository,
      | 'createCommunity'
      | 'getCommunity'
      | 'saveCommunity'
      | 'listCommunities'
      | 'listMemberships'
      | 'replaceMemberships'
    >
  >;
  let service: CommunitiesService;

  beforeEach(() => {
    communities = {
      createCommunity: jest.fn().mockResolvedValue(undefined),
      getCommunity: jest.fn().mockResolvedValue(community()),
      saveCommunity: jest.fn().mockResolvedValue(undefined),
      listCommunities: jest.fn().mockResolvedValue({ items: [community()] }),
      listMemberships: jest.fn().mockResolvedValue([
        {
          PK: 'USER#user-1',
          SK: 'MEMBER#community-1',
          entityType: 'CommunityMembership',
          userId: 'user-1',
          communityId: 'community-1',
          createdAt: '2026-01-01T00:00:00.000Z',
        },
      ]),
      replaceMemberships: jest.fn().mockResolvedValue(undefined),
    };
    service = new CommunitiesService(
      communities as unknown as CommunitiesRepository,
    );
  });

  it('requires an admin to create a community', async () => {
    await expect(
      service.createCommunity(
        request({
          body: { name: 'Kochi Central' },
          context: { userContext: { userId: 'user-1', roles: ['customer'] } },
        }),
      ),
    ).rejects.toBeInstanceOf(ForbiddenError);
  });

  it('creates an active community for an admin', async () => {
    const created = await service.createCommunity(
      request({ body: { name: 'Kochi Central', city: 'Kochi' } }),
    );

    expect(created.status).toBe('active');
    expect(created.name).toBe('Kochi Central');
    expect(communities.createCommunity).toHaveBeenCalled();
  });

  it('generates stable code and location ids for a complete setup record', async () => {
    await service.createCommunity(request({
      body: {
        name: 'Palm Grove Residency',
        accessType: 'GATED_COMMUNITY',
        city: 'Kochi',
        locality: 'Kakkanad',
        postalCode: '682030',
        contactPersonName: 'Anita Menon',
        contactPersonTitle: 'Secretary',
        contactPhone: '+919876543210',
        totalResidentialUnits: 120,
        estimatedVehicleCount: 156,
        leadSource: 'FIELD_SCOUTING',
      },
    }));

    expect(communities.createCommunity).toHaveBeenCalledWith(expect.objectContaining({
      code: 'palm-grove-residency',
      cityId: 'KOCHI',
      localityId: 'KAKKANAD',
      estimatedVehicleCount: 156,
    }));
  });
});
