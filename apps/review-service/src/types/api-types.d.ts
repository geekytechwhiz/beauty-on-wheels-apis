/**
 * Runtime JSON contracts for the review service. Enum values are camelCase; issue, tag and
 * question codes are SCREAMING_SNAKE.
 */

/** Answers of the customer */
export interface SubmitReviewRequest {
  templateId: string;
  templateVersion: number;
  overallRating: number;
  parameterRatings?: {
    questionId: string;
    rating: number;
  }[];
  feedbackTagIds?: string[];
  comment?: string;
}

/** All answers again, replacing the previous ones */
export interface ReviseReviewRequest {
  expectedRevision: number;
  templateId: string;
  templateVersion: number;
  overallRating: number;
  parameterRatings?: {
    questionId: string;
    rating: number;
  }[];
  feedbackTagIds?: string[];
  comment?: string;
}

/** A problem with one visit */
export interface ReportServiceIssueRequest {
  subject: {
    type: 'packageVisit';
    planId: string;
    visitId: string;
  };
  issueCode: 'VEHICLE_DAMAGE' | 'SERVICE_NOT_PERFORMED' | 'INCOMPLETE_WASH' | 'WATER_MARKS' | 'WHEELS_NOT_CLEANED' | 'LATE_SERVICE' | 'OTHER_ISSUE';
  description?: string;
}

/** New template draft */
export interface CreateReviewTemplateRequest {
  name: string;
  scope: {
    packageId?: string;
    communityId?: string;
    serviceCode?: string;
    categoryId?: string;
  };
  content: {
    overallLabel: {
      'en-IN': string;
      'ml-IN'?: string;
    };
    questions: {
      questionId: string;
      metricId: string;
      kind: 'star';
      label: {
        'en-IN': string;
        'ml-IN'?: string;
      };
      order: number;
      required: false;
      enabled: boolean;
      applicableServiceCodes?: string[];
    }[];
    tags: {
      tagId: string;
      issueCode?: 'VEHICLE_DAMAGE' | 'SERVICE_NOT_PERFORMED' | 'INCOMPLETE_WASH' | 'WATER_MARKS' | 'WHEELS_NOT_CLEANED' | 'LATE_SERVICE' | 'OTHER_ISSUE';
      label: {
        'en-IN': string;
        'ml-IN'?: string;
      };
      order: number;
      visibleFor: number[];
      applicableServiceCodes?: string[];
    }[];
    minimumClientSchemaVersion: number;
  };
}

/** New draft content */
export interface SaveReviewTemplateDraftRequest {
  expectedRevision: number;
  content: {
    overallLabel: {
      'en-IN': string;
      'ml-IN'?: string;
    };
    questions: {
      questionId: string;
      metricId: string;
      kind: 'star';
      label: {
        'en-IN': string;
        'ml-IN'?: string;
      };
      order: number;
      required: false;
      enabled: boolean;
      applicableServiceCodes?: string[];
    }[];
    tags: {
      tagId: string;
      issueCode?: 'VEHICLE_DAMAGE' | 'SERVICE_NOT_PERFORMED' | 'INCOMPLETE_WASH' | 'WATER_MARKS' | 'WHEELS_NOT_CLEANED' | 'LATE_SERVICE' | 'OTHER_ISSUE';
      label: {
        'en-IN': string;
        'ml-IN'?: string;
      };
      order: number;
      visibleFor: number[];
      applicableServiceCodes?: string[];
    }[];
    minimumClientSchemaVersion: number;
  };
}

/** Publish the current draft */
export interface PublishReviewTemplateRequest {
  expectedRevision: number;
  effectiveFrom?: string;
}

/** Archive the template */
export interface ArchiveReviewTemplateRequest {
  expectedRevision: number;
}

/** New policy version */
export interface SaveReviewPolicyRequest {
  communityId?: string;
  expectedVersion: number;
  values: {
    reviewWindowHours: number;
    editWindowHours: number;
    maxTags: number;
    maxCommentLength: number;
    maxIssueReportsPerDay: number;
  };
  effectiveFrom?: string;
}

/** Visits that can still be reviewed */
export interface PendingReviewPageResponse {
  success: boolean;
  statusCode: number;
  data: {
    items: {
      subject: {
        type: 'packageVisit';
        planId: string;
        visitId: string;
      };
      service: {
        label: string;
        vehicleLabel: string;
        completedAt?: string;
        serviceLocalDate?: string;
        visitWindowLabel?: string;
      };
      expiresAt: string;
      canSubmit: boolean;
    }[];
    nextToken?: string;
  };
}

/** Data for the review form */
export interface ReviewContextResponse {
  success: boolean;
  statusCode: number;
  data: {
    subject: {
      type: 'packageVisit';
      planId: string;
      visitId: string;
    };
    service: {
      label: string;
      vehicleLabel: string;
      completedAt?: string;
      serviceLocalDate?: string;
      visitWindowLabel?: string;
      validationStatus?: 'pendingReview' | 'approved' | 'rejected';
    };
    eligibility: {
      state: 'ineligible' | 'eligible' | 'reviewed' | 'expired' | 'revoked';
      expiresAt?: string;
      canSubmit: boolean;
      canReportIssue: boolean;
    };
    template: {
      templateId: string;
      templateVersion: number;
      schemaVersion: number;
      minimumClientSchemaVersion: number;
      overallLabel: string;
      questions: {
        questionId: string;
        metricId: string;
        kind: 'star';
        label: string;
        required: boolean;
      }[];
      tags: {
        tagId: string;
        label: string;
        visibleFor: number[];
      }[];
      limits: {
        maxTags: number;
        maxCommentLength: number;
      };
    } | null;
    existingReview: {
      reviewId: string;
      revision: number;
      state: 'submitted' | 'redacted';
      subject: {
        type: 'packageVisit';
        planId: string;
        visitId: string;
      };
      service: {
        label: string;
        vehicleLabel: string;
        completedAt?: string;
        serviceLocalDate?: string;
        visitWindowLabel?: string;
      };
      templateId: string;
      templateVersion: number;
      overallRating: number;
      parameterRatings: {
        questionId: string;
        rating: number;
      }[];
      feedbackTagIds: string[];
      comment?: string;
      createdAt: string;
      updatedAt: string;
      editUntil: string;
      canEdit: boolean;
    } | null;
  };
}

/** Accepted review */
export interface ReviewReceiptResponse {
  success: boolean;
  statusCode: number;
  data: {
    reviewId: string;
    revision: number;
    state: 'submitted';
    createdAt: string;
    editUntil: string;
    caseEvaluationStatus: 'pending';
  };
}

/** One review */
export interface ReviewResponse {
  success: boolean;
  statusCode: number;
  data: {
    reviewId: string;
    revision: number;
    state: 'submitted' | 'redacted';
    subject: {
      type: 'packageVisit';
      planId: string;
      visitId: string;
    };
    service: {
      label: string;
      vehicleLabel: string;
      completedAt?: string;
      serviceLocalDate?: string;
      visitWindowLabel?: string;
    };
    templateId: string;
    templateVersion: number;
    overallRating: number;
    parameterRatings: {
      questionId: string;
      rating: number;
    }[];
    feedbackTagIds: string[];
    comment?: string;
    createdAt: string;
    updatedAt: string;
    editUntil: string;
    canEdit: boolean;
  };
}

/** Page of reviews */
export interface ReviewPageResponse {
  success: boolean;
  statusCode: number;
  data: {
    items: {
      reviewId: string;
      revision: number;
      state: 'submitted' | 'redacted';
      subject: {
        type: 'packageVisit';
        planId: string;
        visitId: string;
      };
      service: {
        label: string;
        vehicleLabel: string;
        completedAt?: string;
        serviceLocalDate?: string;
        visitWindowLabel?: string;
      };
      templateId: string;
      templateVersion: number;
      overallRating: number;
      parameterRatings: {
        questionId: string;
        rating: number;
      }[];
      feedbackTagIds: string[];
      comment?: string;
      createdAt: string;
      updatedAt: string;
      editUntil: string;
      canEdit: boolean;
    }[];
    nextToken?: string;
  };
}

/** Accepted report */
export interface ServiceIssueReceiptResponse {
  success: boolean;
  statusCode: number;
  data: {
    caseId: string;
    status: 'open' | 'triaged' | 'actionRequired' | 'inProgress' | 'resolved' | 'closed' | 'reopened';
    issueCode: 'VEHICLE_DAMAGE' | 'SERVICE_NOT_PERFORMED' | 'INCOMPLETE_WASH' | 'WATER_MARKS' | 'WHEELS_NOT_CLEANED' | 'LATE_SERVICE' | 'OTHER_ISSUE';
    addedToExisting: boolean;
    createdAt: string;
  };
}

/** Page of reported problems */
export interface ServiceIssuePageResponse {
  success: boolean;
  statusCode: number;
  data: {
    items: {
      caseId: string;
      subject: {
        type: 'packageVisit';
        planId: string;
        visitId: string;
      };
      serviceLabel: string;
      serviceLocalDate?: string;
      issueCodes: Array<'VEHICLE_DAMAGE' | 'SERVICE_NOT_PERFORMED' | 'INCOMPLETE_WASH' | 'WATER_MARKS' | 'WHEELS_NOT_CLEANED' | 'LATE_SERVICE' | 'OTHER_ISSUE'>;
      status: 'open' | 'triaged' | 'actionRequired' | 'inProgress' | 'resolved' | 'closed' | 'reopened';
      createdAt: string;
      updatedAt: string;
    }[];
    nextToken?: string;
  };
}

/** One reported problem */
export interface ServiceIssueResponse {
  success: boolean;
  statusCode: number;
  data: {
    caseId: string;
    subject: {
      type: 'packageVisit';
      planId: string;
      visitId: string;
    };
    serviceLabel: string;
    serviceLocalDate?: string;
    issueCodes: Array<'VEHICLE_DAMAGE' | 'SERVICE_NOT_PERFORMED' | 'INCOMPLETE_WASH' | 'WATER_MARKS' | 'WHEELS_NOT_CLEANED' | 'LATE_SERVICE' | 'OTHER_ISSUE'>;
    status: 'open' | 'triaged' | 'actionRequired' | 'inProgress' | 'resolved' | 'closed' | 'reopened';
    createdAt: string;
    updatedAt: string;
    reports: {
      issueCode: 'VEHICLE_DAMAGE' | 'SERVICE_NOT_PERFORMED' | 'INCOMPLETE_WASH' | 'WATER_MARKS' | 'WHEELS_NOT_CLEANED' | 'LATE_SERVICE' | 'OTHER_ISSUE';
      description?: string;
      createdAt: string;
    }[];
  };
}

/** Template */
export interface ReviewTemplateResponse {
  success: boolean;
  statusCode: number;
  data: {
    templateId: string;
    name: string;
    scope: {
      packageId?: string;
      communityId?: string;
      serviceCode?: string;
      categoryId?: string;
    };
    scopeKey: string;
    status: 'draft' | 'published' | 'archived';
    draftRevision: number;
    publishedDraftRevision: number;
    latestVersion: number;
    createdAt: string;
    updatedAt: string;
  };
}

/** Page of templates */
export interface ReviewTemplatePageResponse {
  success: boolean;
  statusCode: number;
  data: {
    items: {
      templateId: string;
      name: string;
      scope: {
        packageId?: string;
        communityId?: string;
        serviceCode?: string;
        categoryId?: string;
      };
      scopeKey: string;
      status: 'draft' | 'published' | 'archived';
      draftRevision: number;
      publishedDraftRevision: number;
      latestVersion: number;
      createdAt: string;
      updatedAt: string;
    }[];
    nextToken?: string;
  };
}

/** Published version. It never changes. */
export interface ReviewTemplateVersionResponse {
  success: boolean;
  statusCode: number;
  data: {
    templateId: string;
    version: number;
    schemaVersion: number;
    scope: {
      packageId?: string;
      communityId?: string;
      serviceCode?: string;
      categoryId?: string;
    };
    publishedAt: string;
    effectiveFrom: string;
    overallLabel: {
      'en-IN': string;
      'ml-IN'?: string;
    };
    questions: {
      questionId: string;
      metricId: string;
      kind: 'star';
      label: {
        'en-IN': string;
        'ml-IN'?: string;
      };
      order: number;
      required: false;
      enabled: boolean;
      applicableServiceCodes?: string[];
    }[];
    tags: {
      tagId: string;
      issueCode?: 'VEHICLE_DAMAGE' | 'SERVICE_NOT_PERFORMED' | 'INCOMPLETE_WASH' | 'WATER_MARKS' | 'WHEELS_NOT_CLEANED' | 'LATE_SERVICE' | 'OTHER_ISSUE';
      label: {
        'en-IN': string;
        'ml-IN'?: string;
      };
      order: number;
      visibleFor: number[];
      applicableServiceCodes?: string[];
    }[];
    minimumClientSchemaVersion: number;
  };
}

/** Policy */
export interface ReviewPolicyResponse {
  success: boolean;
  statusCode: number;
  data: {
    scopeKey: string;
    version: number;
    effectiveFrom: string;
    values: {
      reviewWindowHours: number;
      editWindowHours: number;
      maxTags: number;
      maxCommentLength: number;
      maxIssueReportsPerDay: number;
    };
  };
}

/** Policy in force */
export interface EffectiveReviewPolicyResponse {
  success: boolean;
  statusCode: number;
  data: {
    effective: {
      scopeKey: string;
      version: number;
      effectiveFrom: string;
      values: {
        reviewWindowHours: number;
        editWindowHours: number;
        maxTags: number;
        maxCommentLength: number;
        maxIssueReportsPerDay: number;
      };
    };
    latestVersion: number;
  };
}

/** Platform error envelope */
export interface ErrorResponse {
  success: boolean;
  statusCode: number;
  message: {
    title: string;
    description: string;
    severity: string;
  };
  error: {
    code: string;
    details: {
      field?: string;
      message: string;
    }[];
  };
}
