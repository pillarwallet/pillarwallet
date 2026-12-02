// @flow
/*
    Pillar Wallet: the personal data locker
    Copyright (C) 2021 Stiftung Pillar Project

    This program is free software; you can redistribute it and/or modify
    it under the terms of the GNU General Public License as published by
    the Free Software Foundation; either version 2 of the License, or
    (at your option) any later version.

    This program is distributed in the hope that it will be useful,
    but WITHOUT ANY WARRANTY; without even the implied warranty of
    MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
    GNU General Public License for more details.

    You should have received a copy of the GNU General Public License along
    with this program; if not, write to the Free Software Foundation, Inc.,
    51 Franklin Street, Fifth Floor, Boston, MA 02110-1301 USA.
*/

import * as React from 'react';
import { BackHandler, PermissionsAndroid, Platform, Animated, Easing, TouchableOpacity, Linking } from 'react-native';
import { useFocusEffect, useNavigation } from '@react-navigation/native';
import { useDispatch } from 'react-redux';

import messaging from '@react-native-firebase/messaging';
import WebView from 'react-native-webview';
import { SafeAreaView } from 'react-native-safe-area-context';
import styled from 'styled-components';
import {
  privateKeyToAccount,
} from 'viem/accounts';

// Selectors

// Utils
import { reportLog, logBreadcrumb } from 'utils/common';
import {
  setNotificationsVisibleStatus,
  setNotificationsPermission,
  getNotificationsPermission,
} from 'utils/getNotification';
import { getKeychainDataObject } from 'utils/keychain';
import { getHomeScreenUrlOverride, PRESET_URLS } from 'utils/homeScreenUrl';
import { resolveWebViewBaseUrl, isAllowedWebViewUrl, isTrustedBridgeSender } from 'utils/pillarxEndpoint';

// Translations
import t from 'translations/translate';

// Constants
import { MENU_FLOW } from 'constants/navigationConstants';

// Config
import { getEnv } from 'configs/envConfig';

function FadeInOut({ isVisible, children, onHidden }) {
  // Render immediately on first mount if visible, so there's no blank screen before the text appears.
  const [shouldRender, setShouldRender] = React.useState(isVisible);
  const opacity = React.useRef(new Animated.Value(isVisible ? 1 : 0)).current;
  const previousIsVisible = React.useRef(isVisible);

  React.useEffect(() => {
    if (isVisible) {
      setShouldRender(true);

      // Only animate from 0 on subsequent show transitions; on initial mount we already start at 1.
      if (!previousIsVisible.current) {
        opacity.setValue(0);
      }

      Animated.timing(opacity, {
        toValue: 1,
        duration: 300,
        easing: Easing.in(Easing.ease),
        useNativeDriver: true,
      }).start();
    } else {
      Animated.timing(opacity, {
        toValue: 0,
        duration: 300,
        easing: Easing.out(Easing.ease),
        useNativeDriver: true,
      }).start(({ finished }) => {
        if (finished) {
          setShouldRender(false);
          if (onHidden) onHidden();
        }
      });
    }

    previousIsVisible.current = isVisible;
  }, [isVisible, opacity, onHidden]);

  if (!shouldRender) return null;

  return (
    <Animated.View
      style={{
        opacity,
        position: 'absolute',
        top: 0,
        right: 0,
        bottom: 0,
        left: 0,
        zIndex: 100,
        elevation: 1,
      }}
      pointerEvents="none"
    >
      {children}
    </Animated.View>
  );
}

function Home() {
  const navigation = useNavigation();
  const dispatch = useDispatch();
  const webviewRef = React.useRef<any>(null);
  const [pk, setPk] = React.useState('');
  const [loading, setLoading] = React.useState(true);
  const [retryCount, setRetryCount] = React.useState(0);

  React.useEffect(() => {
    let isMounted = true;
    let timeoutId;

    (async () => {
      try {
        logBreadcrumb('Home', 'Attempting to load private key from keychain', { attempt: retryCount + 1 });
        const keychainData = await getKeychainDataObject(() => null); // Pass custom error handler to prevent alert
        if (!isMounted) return;

        const privateKey = keychainData?.privateKey ?? '';

        if (privateKey) {
          logBreadcrumb('Home', 'Private key successfully loaded from keychain');
          setPk(privateKey);
        } else {
          // Keychain doesn't have private key yet - retry up to 5 times with 500ms delay
          logBreadcrumb('Home', 'No private key found in keychain', { retryCount });
          if (retryCount < 5) {
            timeoutId = setTimeout(() => {
              if (isMounted) {
                setRetryCount((prev) => prev + 1);
              }
            }, 500);
          } else {
            reportLog('Home: Failed to load private key after 5 attempts');
          }
        }
      } catch (error) {
        if (isMounted) {
          reportLog('Home: Failed to get keychain data', error);
        }
      }
    })();

    return () => {
      isMounted = false;
      if (timeoutId) clearTimeout(timeoutId);
    };
  }, [retryCount]);

  React.useEffect(() => {
    // if (status === 'denied' || status === 'granted') return;
    (async () => {
      const status = await getNotificationsPermission();
      if (['never_ask_again', 'granted', 0, 1, '1', '0'].includes(status)) return;
      try {
        if (Platform.OS === 'android' && Platform.Version >= 33) {
          const granted = await PermissionsAndroid.request(PermissionsAndroid.PERMISSIONS.POST_NOTIFICATIONS);
          await setNotificationsPermission(dispatch, granted);
          if (granted === PermissionsAndroid.RESULTS.GRANTED) {
            logBreadcrumb('Notification permission granted', granted);
            await setNotificationsVisibleStatus(dispatch, true);
          } else {
            logBreadcrumb('Notification permission denied', granted);
          }
          return;
        }
        const authStatus = await messaging().requestPermission();
        const enabled =
          authStatus === messaging.AuthorizationStatus.AUTHORIZED ||
          authStatus === messaging.AuthorizationStatus.PROVISIONAL;
        setNotificationsPermission(dispatch, authStatus);
        if (enabled) await setNotificationsVisibleStatus(dispatch, true);
        logBreadcrumb('Firebase messaging permission:', enabled ? 'granted' : 'denied');
      } catch (error) {
        reportLog('Failed to request notification permissions:', error);
      }
    })();
  }, [dispatch]);

  useFocusEffect(
    React.useCallback(() => {
      const onBackPress = () => {
        return true;
      };

      const backHandler = BackHandler.addEventListener('hardwareBackPress', onBackPress);

      return () => backHandler.remove();
    }, []),
  );

  // BigInt replacer for JSON.stringify to handle BigInt values in signing responses
  const bigIntReplacer = React.useCallback((_key, value) => {
    if (Object.prototype.toString.call(value) === '[object BigInt]') {
      return value.toString();
    }
    return value;
  }, []);

  const handleSigningRequest = React.useCallback(
    async (signingType, signingData) => {
      if (!pk) {
        logBreadcrumb('Home', 'Signing request failed: no private key available');
        webviewRef.current?.postMessage(
          JSON.stringify({
            type: 'pillarWalletSigningResponse',
            value: { error: 'Private key not available' },
          }),
          '*',
        );
        return;
      }

      try {
        const pkAccount = privateKeyToAccount(pk);
        let signedResult;

        switch (signingType) {
          case 'signMessage': {
            // signingData should be { message: string | { raw: Hex } }
            signedResult = await pkAccount.signMessage(signingData);
            // signedResult = await viemSignMessage({ message: signingData, privateKey: pk });
            break;
          }
          case 'signTransaction': {
            // signingData should be transaction parameters like { chainId, to, value, gas, etc. }
            signedResult = await pkAccount.signTransaction(signingData);
            break;
          }
          case 'signTypedData': {
            // signingData should be { domain, types, primaryType, message }
            signedResult = await pkAccount.signTypedData(signingData);
            break;
          }
          case 'signAuthorization': {
            // For signAuthorization, the result contains BigInt values (v field)
            // that need to be serialized as strings
            signedResult = await pkAccount.signAuthorization(signingData);
            break;
          }
          default:
            throw new Error(`Unknown signing type: ${signingType}`);
        }

        logBreadcrumb('Home', `Signing request successful: ${signingType}`);

        // For signAuthorization, stringify the result separately with BigInt replacer
        // since it contains BigInt values that can't be stringified directly
        const resultValue =
          signingType === 'signAuthorization' ? JSON.stringify(signedResult, bigIntReplacer) : signedResult;

        // Use bigIntReplacer on the outer JSON.stringify to handle any BigInt values
        // that might be in non-signAuthorization responses (e.g., transaction values)
        webviewRef.current?.postMessage(
          JSON.stringify(
            {
              type: 'pillarWalletSigningResponse',
              value: { result: resultValue },
            },
            bigIntReplacer,
          ),
          '*',
        );
      } catch (error) {
        logBreadcrumb('Home', `Signing request failed: ${signingType}`, { error: error.message });
        reportLog(`Home: Signing request failed for ${signingType}`, error);
        webviewRef.current?.postMessage(
          JSON.stringify({
            type: 'pillarWalletSigningResponse',
            value: { error: error.message || 'Signing failed' },
          }),
          '*',
        );
      }
    },
    [pk, bigIntReplacer],
  );

  const onWebViewMessage = (event) => {
    // Messages arrive from every frame on the page. Only handle those sent by
    // a frame on an allowlisted host, so an embedded third-party iframe
    // cannot use the signing bridge. Exception: Android WebViews without
    // WEB_MESSAGE_LISTENER support report the top page's URL for every
    // frame, so the check cannot tell frames apart there.
    if (!isTrustedBridgeSender(event?.nativeEvent?.url)) {
      logBreadcrumb('Home', 'Ignored bridge message from untrusted frame');
      return;
    }

    const data = JSON.parse(event?.nativeEvent?.data) || null;

    /** Top level Authentication Requests */
    if (data?.type === 'pillarXAuthRequest' && data?.value === 'settings') {
      // Open Menu
      navigation.navigate(MENU_FLOW);
    }

    /** Navigation Requests */
    if (data?.type === 'pillarXNavigationRequest' && data?.value === 'openExternalUrl') {
      const url = data?.data?.url;
      if (url) {
        logBreadcrumb('Home', 'Opening external URL', { url });
        Linking.openURL(url).catch((error) => {
          logBreadcrumb('Home', 'Failed to open external URL', { error: error.message, url });
          reportLog('Home: Failed to open external URL', error);
        });
      } else {
        logBreadcrumb('Home', 'Invalid navigation request: missing URL');
        reportLog('Home: Invalid navigation request - missing URL', null);
      }
    }

    /** Signing Requests */
    if (data?.type === 'pillarXSigningRequest') {
      let signingType;
      let signingData;

      try {
        // The signing data can be in data.value (as stringified JSON) or in a separate field
        // First, check if data.value is a stringified JSON containing both type and data
        if (typeof data?.value === 'string' && data.value.trim().startsWith('{')) {
          try {
            const parsedValue = JSON.parse(data.value);
            if (parsedValue && typeof parsedValue === 'object' && parsedValue.type && parsedValue.data) {
              signingType = parsedValue.type;
              signingData = parsedValue.data;
              if (['signMessage', 'signTransaction', 'signTypedData', 'signAuthorization'].includes(signingType)) {
                handleSigningRequest(signingType, signingData);
                return;
              }
            }
          } catch {
            // If parsing fails, treat data.value as the signing type
          }
        }

        // Otherwise, data.value is the signing type string
        signingType = data?.value;

        // Parse the signing data from data.data or data.params
        if (typeof data?.data === 'string') {
          signingData = JSON.parse(data.data);
        } else if (typeof data?.params === 'string') {
          signingData = JSON.parse(data.params);
        } else if (data?.data) {
          signingData = data.data;
        } else if (data?.params) {
          signingData = data.params;
        } else {
          throw new Error('No signing data provided');
        }

        if (['signMessage', 'signTransaction', 'signTypedData', 'signAuthorization'].includes(signingType)) {
          handleSigningRequest(signingType, signingData);
        } else {
          throw new Error(`Invalid signing type: ${signingType}`);
        }
      } catch (error) {
        logBreadcrumb('Home', 'Failed to parse signing request', { error: error.message });
        reportLog('Home: Failed to parse signing request', error);
        webviewRef.current?.postMessage(
          JSON.stringify({
            type: 'pillarWalletSigningResponse',
            value: { error: error.message || 'Invalid signing request' },
          }),
          '*',
        );
      }
    }
  };

  const [customUrl, setCustomUrl] = React.useState<?string>(null);
  const [isLoadingUrl, setIsLoadingUrl] = React.useState(true);

  const loadCustomUrl = React.useCallback(async () => {
    try {
      setIsLoadingUrl(true);
      const override = await getHomeScreenUrlOverride();
      setCustomUrl(override);
    } catch (error) {
      logBreadcrumb('Home', 'Failed to load custom URL override', { error: error.message });
    } finally {
      setIsLoadingUrl(false);
    }
  }, []);

  React.useEffect(() => {
    loadCustomUrl();
  }, [loadCustomUrl]);

  // Reload URL when screen comes into focus (e.g., returning from settings)
  useFocusEffect(
    React.useCallback(() => {
      loadCustomUrl();
    }, [loadCustomUrl]),
  );

  const pillarXEndpoint = React.useMemo(() => {
    // The endpoint is hardcoded per environment in configs/envConfig.js
    // (https://pillarx.app in production). It is deliberately NOT read from
    // Firebase Remote Config: this WebView exposes the native signing
    // bridge, so its URL must not be changeable without shipping a build.
    if (isLoadingUrl || !customUrl) {
      return getEnv().PILLARX_ENDPOINT;
    }
    // Stored override from the hidden Home Screen URL setting
    return customUrl;
  }, [customUrl, isLoadingUrl]);

  // Final gate: resolve against the hardcoded host allowlist so a stored
  // override cannot point the signing-bridge WebView at another host in
  // production builds (custom hosts remain available in __DEV__).
  const baseUrl = React.useMemo(() => resolveWebViewBaseUrl(pillarXEndpoint), [pillarXEndpoint]);
  const devicePlatform = encodeURIComponent(Platform.OS);
  const eoaAddress = React.useMemo(() => {
    if (!pk) return '';
    try {
      const pkAccount = privateKeyToAccount(pk);
      return encodeURIComponent(pkAccount.address || '');
    } catch (error) {
      logBreadcrumb('Home', 'Failed to derive EOA address from private key', { error: error.message });
      return '';
    }
  }, [pk]);
  // eslint-disable-next-line i18next/no-literal-string
  const webviewUrl = `${baseUrl}?devicePlatform=${devicePlatform}&eoaAddress=${eoaAddress}`;

  const overlayVisible = !pk || loading || isLoadingUrl;
  const [webViewVisible, setWebViewVisible] = React.useState(false);

  React.useEffect(() => {
    if (overlayVisible) setWebViewVisible(false);
  }, [overlayVisible]);

  // Check if current URL is a custom URL (not production, staging, or default)
  const isCustomUrl = React.useMemo(() => {
    if (isLoadingUrl || !customUrl || customUrl === '') {
      return false;
    }
    // Check if it's not one of the preset URLs (check base URL without query params)
    const baseCustomUrl = customUrl.split('?')[0].replace(/\/$/, '');
    const baseProduction = PRESET_URLS.PRODUCTION.replace(/\/$/, '');
    const baseStaging = PRESET_URLS.STAGING.replace(/\/$/, '');

    return baseCustomUrl !== baseProduction && baseCustomUrl !== baseStaging;
  }, [customUrl, isLoadingUrl]);

  // Long press handler for Settings access when custom URL is set
  const settingsLongPressTimerRef = React.useRef<?TimeoutID>(null);
  const settingsLongPressStartTimeRef = React.useRef<?number>(null);

  const handleSettingsLongPress = React.useCallback(() => {
    navigation.navigate(MENU_FLOW);
  }, [navigation]);

  const handleSettingsPressIn = React.useCallback(() => {
    if (!isCustomUrl) return;
    settingsLongPressStartTimeRef.current = Date.now();
    settingsLongPressTimerRef.current = setTimeout(() => {
      const startTime = settingsLongPressStartTimeRef.current;
      if (startTime && Date.now() - startTime >= 5000) {
        handleSettingsLongPress();
      }
    }, 5000);
  }, [isCustomUrl, handleSettingsLongPress]);

  const handleSettingsPressOut = React.useCallback(() => {
    if (settingsLongPressTimerRef.current) {
      clearTimeout(settingsLongPressTimerRef.current);
      settingsLongPressTimerRef.current = null;
    }
    settingsLongPressStartTimeRef.current = null;
  }, []);

  React.useEffect(() => {
    return () => {
      if (settingsLongPressTimerRef.current) {
        clearTimeout(settingsLongPressTimerRef.current);
      }
    };
  }, []);

  return (
    <SafeArea>
      {pk && (
        <WebView
          ref={webviewRef}
          source={{
            // eslint-disable-next-line i18next/no-literal-string
            uri: webviewUrl,
          }}
          bounces={false}
          onMessage={onWebViewMessage}
          onLoadEnd={() => setLoading(false)}
          onError={(syntheticEvent) => {
            const { nativeEvent } = syntheticEvent;
            logBreadcrumb('WebView error', nativeEvent);
            reportLog('WebView failed to load', nativeEvent);
          }}
          onHttpError={(syntheticEvent) => {
            const { nativeEvent } = syntheticEvent;
            logBreadcrumb('WebView HTTP error', nativeEvent);
          }}
          style={{ flex: 1, backgroundColor: 'transparent', opacity: webViewVisible ? 1 : 0 }}
          scalesPageToFit={false}
          showsHorizontalScrollIndicator={false}
          showsVerticalScrollIndicator={false}
          // Restrict top-frame navigation to allowlisted hosts in production
          // so the WebView cannot be driven to an attacker origin that would
          // inherit the native signing bridge. Sub-frames and development
          // builds are left unrestricted.
          onShouldStartLoadWithRequest={(request) => {
            if (__DEV__) return true;
            if (request?.isTopFrame === false) return true;
            return isAllowedWebViewUrl(request?.url);
          }}
          // eslint-disable-next-line i18next/no-literal-string
          injectedJavaScript={`
            const meta = document.createElement('meta');
            meta.setAttribute('content', 'width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no');
            meta.setAttribute('name', 'viewport');
            document.getElementsByTagName('head')[0].appendChild(meta);
          `}
        />
      )}
      {isCustomUrl && pk && !overlayVisible && (
        <SettingsAccessOverlay
          onPressIn={handleSettingsPressIn}
          onPressOut={handleSettingsPressOut}
          activeOpacity={1}
        />
      )}
      <FadeInOut isVisible={overlayVisible} onHidden={() => setWebViewVisible(true)}>
        <LoadingContainer pointerEvents="none">
          <LoadingText>{t('home.loading')}</LoadingText>
        </LoadingContainer>
      </FadeInOut>
    </SafeArea>
  );
}

const SafeArea = styled(SafeAreaView)`
  flex: 1;
  background-color: ${({ theme }) => theme.colors.grayPrimary};
`;

const LoadingContainer = styled.View`
  width: 100%;
  height: 100%;
  background-color: ${({ theme }) => theme.colors.grayPrimary};
  justify-content: center;
  align-items: center;
`;

const LoadingText = styled.Text`
  font-size: 16px;
  color: white;
  font-weight: 600;
  text-align: center;
`;

const SettingsAccessOverlay = styled(TouchableOpacity)`
  position: absolute;
  top: 0;
  right: 0;
  width: 80px;
  height: 80px;
  z-index: 1000;
  elevation: 1000;
  background-color: transparent;
`;

export default Home;
