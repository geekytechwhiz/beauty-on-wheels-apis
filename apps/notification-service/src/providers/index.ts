import { flags } from '../configs/env.config';
import { ExpoPushProvider } from './expo-push.provider';
import { FakePushProvider } from './fake-push.provider';
import type { PushProvider } from './push-provider';

let provider: PushProvider | undefined;

export function getPushProvider(): PushProvider {
  provider ??= flags.livePush ? new ExpoPushProvider() : new FakePushProvider();
  return provider;
}
