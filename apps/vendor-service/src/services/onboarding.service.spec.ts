import { LambdaRequest } from '@api-hub/utils';
import {
  ConflictError,
  ForbiddenError,
  NotFoundError,
  UnauthorizedError,
  ValidationError,
} from '@api-hub/utils';

import { OnboardingService } from './onboarding.service';
import { VendorsRepository } from '../repositories/vendors.repository';
import { BranchesRepository } from '../repositories/branches.repository';
import { DocumentsRepository } from '../repositories/documents.repository';
import { DocumentStorage } from '../storage/document-storage';
import {
  VendorAddressDdbItem,
  VendorDdbItem,
  VendorOwnerDdbItem,
} from '../types/repository.types';

function authRequest(overrides: Record<string, unknown> = {}): LambdaRequest {
  return {
    pathParameters: { vendorId: 'vendor-1', ...(overrides.pathParameters as object) },
    params: { vendorId: 'vendor-1', ...(overrides.params as object) },
    body: overrides.body,
    context: {
      userContext: { userId: 'user-1' },
      ...(overrides.context as object),
    },
    ...overrides,
  } as unknown as LambdaRequest;
}

function vendorItem(overrides: Partial<VendorDdbItem> = {}): VendorDdbItem {
  return {
    PK: 'VENDOR#vendor-1',
    SK: 'PROFILE',
    vendorId: 'vendor-1',
    ownerUserId: 'user-1',
     businessType: 'BUSINESS',
    status: 'PENDING_VERIFICATION',
    operationalStatus: 'OFFLINE',
    onboardingStatus: 'DRAFT',
    currentSection: 'BUSINESS_INFO',
    completedSections: [],
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    GSI1PK: 'VENDOR',
    GSI1SK: 'STATUS#PENDING_VERIFICATION#OPERATIONAL#OFFLINE#2026-01-01T00:00:00.000Z#vendor-1',
    entityType: 'Vendor',
    ...overrides,
  };
}

function ownerItem(): VendorOwnerDdbItem {
  return {
    PK: 'VENDOR#vendor-1',
    SK: 'OWNER',
    vendorId: 'vendor-1',
    userId: 'user-1',
    fullName: 'Priya Sharma',
    email: 'priya@example.com',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    GSI1PK: 'OWNER#user-1',
    GSI1SK: 'VENDOR#vendor-1',
    entityType: 'VendorOwner',
  };
}

function addressItem(): VendorAddressDdbItem {
  return {
    PK: 'VENDOR#vendor-1',
    SK: 'ADDRESS',
    vendorId: 'vendor-1',
    addressLine1: '1 Main',
    city: 'Bengaluru',
    state: 'KA',
    country: 'IN',
    postalCode: '560001',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    entityType: 'VendorAddress',
  };
}

describe('OnboardingService', () => {
  let vendorsRepository: jest.Mocked<VendorsRepository>;
  let branchesRepository: jest.Mocked<BranchesRepository>;
  let documentsRepository: jest.Mocked<DocumentsRepository>;
  let documentStorage: jest.Mocked<DocumentStorage>;
  let service: OnboardingService;

  beforeEach(() => {
    vendorsRepository = {
      getVendorById: jest.fn().mockResolvedValue(vendorItem()),
      queryVendorItems: jest.fn().mockResolvedValue([vendorItem(), ownerItem()]),
      putSection: jest.fn().mockResolvedValue(undefined),
    } as unknown as jest.Mocked<VendorsRepository>;

    branchesRepository = {
      getBranch: jest.fn(),
      listBranches: jest.fn().mockResolvedValue([]),
    } as unknown as jest.Mocked<BranchesRepository>;

    documentsRepository = {
      findByDocumentType: jest.fn().mockResolvedValue(null),
    } as unknown as jest.Mocked<DocumentsRepository>;

    documentStorage = {
      createUploadUrl: jest.fn().mockImplementation(async (params) => ({
        bucket: 'docs',
        objectKey: params.objectKey,
        uploadUrl: 'https://s3.example/upload',
        expiresIn: 900,
      })),
      createDownloadUrl: jest.fn(),
      headObject: jest.fn(),
      readPrefix: jest.fn(),
      deleteObject: jest.fn().mockResolvedValue(undefined),
    };

    service = new OnboardingService(vendorsRepository);
  });

  it('rejects onboarding reads when the caller is unauthenticated', async () => {
    await expect(
      service.getvendoronboarding(
        authRequest({ context: { userContext: {} } }),
      ),
    ).rejects.toThrow(UnauthorizedError);
  });

  it('returns 404 when the vendor does not exist', async () => {
    vendorsRepository.getVendorById.mockResolvedValue(null);

    await expect(service.getvendoronboarding(authRequest())).rejects.toThrow(
      NotFoundError,
    );
  });

  it('forbids access when the caller does not own the vendor', async () => {
    vendorsRepository.getVendorById.mockResolvedValue(
      vendorItem({ ownerUserId: 'other-user' }),
    );

    await expect(service.getvendoronboarding(authRequest())).rejects.toThrow(
      ForbiddenError,
    );
  });

  it('returns backend-authoritative onboarding progress', async () => {
    vendorsRepository.queryVendorItems.mockResolvedValue([vendorItem()]);

    const result = await service.getvendoronboarding(authRequest());

    expect(result.vendorId).toBe('vendor-1');
    expect(result.status).toBe('DRAFT');
    expect(result.currentSection).toBe('BUSINESS_INFO_AND_OWNER');
    expect(result.completedSections).toEqual([]);
  });

  function businessInfoAndOwner(owner: Record<string, unknown> = {}) {
    return {
      section: 'BUSINESS_INFO_AND_OWNER',
      data: {
        businessInfo: {
          businessType: 'BUSINESS',
          businessName: 'ABC Car Wash',
          contactName: 'Priya',
          phoneNumber: '+919876543210',
        },
        ownerDetails: {
          fullName: 'Priya Sharma',
          designation: 'Founder',
          email: 'priya@example.com',
          phoneNumber: '+919037243199',
          ...owner,
        },
      },
    };
  }

  it('masks bank account numbers in onboarding responses', async () => {
    vendorsRepository.queryVendorItems.mockResolvedValue([
      vendorItem(),
      {
        PK: 'VENDOR#vendor-1',
        SK: 'BANK',
        vendorId: 'vendor-1',
        accountHolderName: 'Priya',
        accountNumber: '123456789012',
        ifscCode: 'HDFC0001234',
        bankName: 'HDFC',
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
        entityType: 'VendorBank' as const,
      },
    ]);

    const result = await service.getvendoronboarding(authRequest());

    expect(result.sections.BANK_DETAILS?.accountNumberLast4).toBe('9012');
    expect(result.sections.BANK_DETAILS).not.toHaveProperty('accountNumber');
  });

  it('rejects submit-review when a required document is missing', async () => {
    vendorsRepository.queryVendorItems.mockResolvedValue([
      vendorItem({ onboardingStatus: 'IN_PROGRESS' }),
      ownerItem(),
      addressItem(),
    ]);

    await expect(service.submitvendorforreview(authRequest())).rejects.toThrow(
      /GST_REGISTRATION is missing/,
    );
    expect(vendorsRepository.putSection).not.toHaveBeenCalled();
  });

  it('rejects submit-review when a required document is still uploading', async () => {
    vendorsRepository.getVendorById.mockResolvedValue(
      vendorItem({
         businessType: 'BUSINESS',
        businessName: 'ABC Car Wash',
        contactName: 'Priya',
        phoneNumber: '+919876543210',
        onboardingStatus: 'IN_PROGRESS',
      }),
    );
    vendorsRepository.queryVendorItems.mockResolvedValue([
      vendorItem({
         businessType: 'BUSINESS',
        businessName: 'ABC Car Wash',
        contactName: 'Priya',
        phoneNumber: '+919876543210',
        onboardingStatus: 'IN_PROGRESS',
      }),
      ownerItem(),
      addressItem(),
      {
        PK: 'VENDOR#vendor-1',
        SK: 'BRANCH#branch-1',
        branchId: 'branch-1',
        vendorId: 'vendor-1',
        name: 'Main',
        isPrimary: true,
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
        entityType: 'VendorBranch',
      },
      {
        PK: 'VENDOR#vendor-1',
        SK: 'DOCUMENT#gst',
        documentId: 'gst',
        vendorId: 'vendor-1',
        documentType: 'GST_REGISTRATION',
        fileName: 'gst.pdf',
        contentType: 'application/pdf',
        bucket: 'docs',
        objectKey: 'vendors/vendor-1/documents/gst.pdf',
        status: 'PENDING_UPLOAD',
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
        entityType: 'VendorDocument',
      },
      {
        PK: 'VENDOR#vendor-1',
        SK: 'DOCUMENT#biz',
        documentId: 'biz',
        vendorId: 'vendor-1',
        documentType: 'BUSINESS_REGISTRATION',
        fileName: 'biz.pdf',
        contentType: 'application/pdf',
        bucket: 'docs',
        objectKey: 'vendors/vendor-1/documents/biz.pdf',
        status: 'UPLOADED',
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
        entityType: 'VendorDocument',
      },
      {
        PK: 'VENDOR#vendor-1',
        SK: 'DOCUMENT#ins',
        documentId: 'ins',
        vendorId: 'vendor-1',
        documentType: 'COMMERCIAL_INSURANCE',
        fileName: 'ins.pdf',
        contentType: 'application/pdf',
        bucket: 'docs',
        objectKey: 'vendors/vendor-1/documents/ins.pdf',
        status: 'UPLOADED',
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
        entityType: 'VendorDocument',
      },
    ]);

    await expect(service.submitvendorforreview(authRequest())).rejects.toThrow(
      ValidationError,
    );
    await expect(service.submitvendorforreview(authRequest())).rejects.toThrow(
      /GST_REGISTRATION is still uploading/,
    );
  });

  it('submits for review when every required document is uploaded', async () => {
    const profile = vendorItem({
       businessType: 'BUSINESS',
      businessName: 'ABC Car Wash',
      contactName: 'Priya',
      phoneNumber: '+919876543210',
      email: 'priya@example.com',
      onboardingStatus: 'IN_PROGRESS',
    });
    vendorsRepository.getVendorById.mockResolvedValue(profile);
    vendorsRepository.queryVendorItems.mockResolvedValue([
      profile,
      ownerItem(),
      addressItem(),
      {
        PK: 'VENDOR#vendor-1',
        SK: 'BRANCH#branch-1',
        branchId: 'branch-1',
        vendorId: 'vendor-1',
        name: 'Main',
        isPrimary: true,
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
        entityType: 'VendorBranch',
      },
      ...['GST_REGISTRATION', 'BUSINESS_REGISTRATION', 'COMMERCIAL_INSURANCE'].map(
        (documentType) => ({
          PK: 'VENDOR#vendor-1',
          SK: `DOCUMENT#${documentType}`,
          documentId: documentType,
          vendorId: 'vendor-1',
          documentType,
          fileName: `${documentType}.pdf`,
          contentType: 'application/pdf',
          bucket: 'docs',
          objectKey: `vendors/vendor-1/documents/${documentType}.pdf`,
          status: 'UPLOADED' as const,
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:00:00.000Z',
          entityType: 'VendorDocument' as const,
        }),
      ),
      {
        PK: 'VENDOR#vendor-1',
        SK: 'BANK',
        vendorId: 'vendor-1',
        accountHolderName: 'Priya',
        accountNumber: '123456789012',
        ifscCode: 'HDFC0001234',
        bankName: 'HDFC',
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
        entityType: 'VendorBank' as const,
      },
    ]);

    const result = await service.submitvendorforreview(authRequest());

    expect(result.status).toBe('PENDING_REVIEW');
    expect(vendorsRepository.putSection).toHaveBeenCalled();
  });

  it('returns the current application when onboarding is already submitted', async () => {
    vendorsRepository.getVendorById.mockResolvedValue(
      vendorItem({
        onboardingStatus: 'PENDING_REVIEW',
        applicationId: 'app-1',
      }),
    );
    vendorsRepository.queryVendorItems.mockResolvedValue([
      vendorItem({
        onboardingStatus: 'PENDING_REVIEW',
        applicationId: 'app-1',
      }),
    ]);

    const result = await service.submitvendorforreview(authRequest());

    expect(result.status).toBe('DRAFT');
    expect(result.applicationId).toBe('app-1');
    expect(vendorsRepository.putSection).not.toHaveBeenCalled();
  });

  it('rejects submit-review for incomplete non-document sections after documents are uploaded', async () => {
    vendorsRepository.queryVendorItems.mockResolvedValue([
      vendorItem({ onboardingStatus: 'IN_PROGRESS' }),
      ...['GST_REGISTRATION', 'BUSINESS_REGISTRATION', 'COMMERCIAL_INSURANCE'].map(
        (documentType) => ({
          PK: 'VENDOR#vendor-1',
          SK: `DOCUMENT#${documentType}`,
          documentId: documentType,
          vendorId: 'vendor-1',
          documentType,
          fileName: `${documentType}.pdf`,
          contentType: 'application/pdf',
          bucket: 'docs',
          objectKey: `vendors/vendor-1/documents/${documentType}.pdf`,
          status: 'UPLOADED' as const,
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:00:00.000Z',
          entityType: 'VendorDocument' as const,
        }),
      ),
    ]);

    await expect(service.submitvendorforreview(authRequest())).rejects.toThrow(
      ConflictError,
    );
  });
});
