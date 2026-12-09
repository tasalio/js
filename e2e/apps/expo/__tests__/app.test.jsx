// The SDK in an Expo Router app under jest-expo: React Native's own error guard, a simulated Hermes
// rejection tracker, AppState from React Native's jest mocks, AsyncStorage's jest mock (passed in: jest
// cannot run the dynamic import the SDK finds it with), and real fetch to the mock ingest and to an API
// on @tasalio/node.
require('@react-native/js-polyfills/error-guard');
global.ErrorUtils.setGlobalHandler(() => {});
let tracker;
Object.defineProperty(globalThis, 'fetch', { value: globalThis.nodeFetch, writable: true, configurable: true });
globalThis.HermesInternal = { hasPromise: () => true, enablePromiseRejectionTracker: (o) => (tracker = o) };
jest.mock('@react-native-async-storage/async-storage', () => require('@react-native-async-storage/async-storage/jest'));

import { act, fireEvent, renderRouter, screen } from 'expo-router/testing-library';
import { router, Slot } from 'expo-router';
import { AppState, Pressable, Text } from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { flush, getClient, init, track } from '@tasalio/react-native';
import { useTasalioScreens } from '@tasalio/react-native/expo-router';

init({ key: 'tsl_pk_e2e', host: process.env.INGEST, storage: AsyncStorage, tracePropagationTargets: ['127.0.0.1'], flushIntervalMs: 200 });

function Layout() {
  useTasalioScreens();
  return <Slot />;
}
const Home = () => (
  <Pressable testID="buy" onPress={() => track('bought', { plan: 'pro' })}>
    <Text>Buy</Text>
  </Pressable>
);
const User = () => <Text>User</Text>;

test('an Expo Router app reports to Tasalio', async () => {
  await getClient().ready;
  await renderRouter({ _layout: Layout, index: Home, 'users/[id]': User }, { initialUrl: '/' });
  await fireEvent.press(screen.getByTestId('buy'));
  await act(() => router.push('/users/42'));
  await screen.findByText('User');
  expect((await fetch(`${process.env.API}/charge`)).status).toBe(500);
  global.ErrorUtils.reportError(new Error('render crashed'));
  tracker.onUnhandled(1, new Error('promise rejected'));
  const change = AppState.addEventListener.mock.calls.at(-1)[1];
  await act(() => change('background'));
  expect(await flush()).toBe(true);
});
