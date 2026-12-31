import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { runWithCorsContext } from '@api-hub/utils';
import { getTemplateCatalog, getWhatsAppMessageService } from '../composition';
import { handleSendMessageRequest, isSendMessageRequest } from '../services/message-http';
import { handleTemplateInventoryRequest, isTemplateInventoryRequest } from '../services/template-http';
import { fromApiGatewayEvent } from '../services/webhook-http';

export async function handler(
  event: APIGatewayProxyEvent,
): Promise<APIGatewayProxyResult> {
  return runWithCorsContext(event, async () => {
    const request = fromApiGatewayEvent(event);
    const response = isTemplateInventoryRequest(request)
      ? await handleTemplateInventoryRequest(request, () => getTemplateCatalog())
      : await handleSendMessageRequest(request, () => getWhatsAppMessageService());
    return {
      statusCode: response.statusCode,
      body: response.body,
      headers: response.headers,
    };
  });
}

export { isSendMessageRequest };
