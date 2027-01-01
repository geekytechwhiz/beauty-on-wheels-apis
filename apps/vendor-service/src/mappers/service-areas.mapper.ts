import { ServiceArea } from '../types/api-types';
import { ServiceAreaDdbItem } from '../types/repository.types';

export class ServiceAreasMapper {
  static toDomain(item: ServiceAreaDdbItem): ServiceArea {
    return {
      serviceAreaId: item.serviceAreaId,
      vendorId: item.vendorId,
      name: item.name,
      city: item.city,
      state: item.state,
      postalCodes: item.postalCodes,
      center: item.center,
      radiusKm: item.radiusKm,
      active: item.active,
      createdAt: item.createdAt,
      updatedAt: item.updatedAt,
    };
  }
}
