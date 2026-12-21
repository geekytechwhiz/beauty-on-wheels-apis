import { paiseToRupees } from './catalog-validation';
import { CatalogKeyBuilder } from '../utils/constants/catalog-key-builder';
import {
  OfferingEntity,
  ServiceEntity,
} from '../utils/types/catalog-domain.types';

/**
 * Projects a modern OFFERING row into the ServiceEntity shape used by
 * community-mapping builders and discovery writers. Community rows keep
 * `serviceId = offeringId`; they do not require a legacy SERVICE item.
 */
export function offeringAsServiceProjection(offering: OfferingEntity): ServiceEntity {
  const vehiclePricing = offering.vehiclePricing.map((entry) => ({
    vehicleType: entry.vehicleType,
    price: paiseToRupees(entry.price),
    durationMinutes: entry.durationMinutes,
  }));
  return {
    PK: CatalogKeyBuilder.categoryPk(offering.categoryId),
    SK: CatalogKeyBuilder.serviceSk(offering.offeringId),
    entityType: 'SERVICE',
    vendorId: offering.vendorId,
    categoryId: offering.categoryId,
    serviceId: offering.offeringId,
    name: offering.name,
    ...(offering.description === undefined ? {} : { description: offering.description }),
    vehiclePricing,
    durationMinutes: offering.durationMinutes,
    vehicleTypes: [...offering.vehicleTypes],
    basePrice: paiseToRupees(offering.basePrice),
    displayOrder: offering.displayOrder,
    active: offering.active,
    version: offering.version,
    createdAt: offering.createdAt,
    updatedAt: offering.updatedAt,
  };
}
