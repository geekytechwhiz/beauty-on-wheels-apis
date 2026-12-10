import { LambdaRequest, BaseError } from "@api-hub/utils";
import {
    createLogger,
    createChildLogger
} from "@api-hub/observability";
import { resolveApplicationRoles } from "@api-hub/authentication-core";

import {
    ProfileRepository,
    getProfileRepository
} from "../repositories/profile.repository";
import { MeResponse, Profile } from "../types/repository.types";

const baseLogger = createLogger({
    service: "profile-service",
    redactPII: true,
});

export class ProfileService {

    private readonly logger =
        createChildLogger(
            baseLogger,
            {
                service: "ProfileService"
            }
        );

    constructor(
        private readonly repository: ProfileRepository = getProfileRepository()
    ) {}

    async getme(
        request: LambdaRequest
    ): Promise<MeResponse> {
        this.logger.info({
            event: "getme",
        });

        const userId = request.context.userContext?.userId;
        if (!userId) {
            throw new BaseError("Unauthorized", 401, "UNAUTHORIZED");
        }

        const [profile, user, roleIds] = await Promise.all([
            this.repository.getProfile(userId),
            this.repository.getUser(userId),
            this.repository.getUserRoles(userId),
        ]);

        if (!user && !profile) {
            throw new BaseError("User not found", 404, "USER_NOT_FOUND");
        }

        // Never expose passwordHash; merge META + PROFILE (profile wins on overlap).
        const safeUser = user
            ? (({ passwordHash: _passwordHash, ...rest }) => rest)(user)
            : { userId };

        return {
            ...safeUser,
            ...(profile ?? {}),
            userId,
            firstName: profile?.firstName ?? '',
            lastName: profile?.lastName ?? '',
            // Legacy identities predate userType and remain customers.
            userType: user?.userType ?? 'CUSTOMER',
            // Application roles only. Legacy roleId "user" is not a role.
            roles: resolveApplicationRoles(roleIds),
            hasPassword: Boolean(user?.passwordHash),
        };
    }

    async getProfile(userId: string): Promise<Profile | null> {
        return this.repository.getProfile(userId);
    }

    /** Authenticated caller only; this deliberately accepts no target id. */
    async getProvisioningStatus(request: LambdaRequest): Promise<{
        status: 'PENDING' | 'LINKED' | 'FAILED' | 'NOT_REQUIRED';
        userId?: string;
    }> {
        const userId = request.context.userContext?.userId;
        if (!userId) throw new BaseError('Unauthorized', 401, 'UNAUTHORIZED');
        const provisioning = (await this.repository.getProfile(userId))?.userProvisioning;
        if (!provisioning) return { status: 'NOT_REQUIRED' };
        return provisioning.userId
            ? { status: provisioning.status, userId: provisioning.userId }
            : { status: provisioning.status };
    }

    async updateProfile(profile: Profile): Promise<Profile> {
        return this.repository.updateProfile(profile);
    }

    async deleteProfile(userId: string): Promise<void> {
        return this.repository.deleteProfile(userId);
    }
}

let service: ProfileService;

export function getProfileService() {
    if (!service) {
        service = new ProfileService();
    }
    return service;
}
