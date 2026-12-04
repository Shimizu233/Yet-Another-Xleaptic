/*
 * Includes an adaptation of xleaptic's GesturePanel preview-only behavior.
 * Upstream license: Apache-2.0; see LICENSE-APACHE and NOTICE.
 * Modification: React Native preview state integrated with gesture editing.
 */
import {useCallback, useEffect, useMemo, useRef, useState} from 'react';
import {
  Alert,
  AppState,
  PermissionsAndroid,
  Platform,
  Pressable,
  ScrollView,
  StatusBar,
  StyleSheet,
  Switch,
  Text,
  View,
} from 'react-native';
import {SafeAreaProvider, useSafeAreaInsets} from 'react-native-safe-area-context';
import NativeRingControl from './src/native/NativeRingControl';
import {RingController} from './src/core/RingController';
import {
  ActionLabels,
  emptyBinding,
  EVENT_MODE,
  Gesture,
  GestureLabels,
  Gestures,
} from './src/core/protocol';
import type {ActionBinding} from './src/core/protocol';
import {
  defaultRingConfig,
  emptyConfig,
  parseConfig,
  PersistedConfig,
  RingConfig,
} from './src/core/config';
import type {ConnectionState, DeviceItem} from './src/native/events';
import {ActionEditor} from './src/ui/ActionEditor';
import {hasDisplayableDeviceName} from './src/core/devices';

function App() {
  return (
    <SafeAreaProvider>
      <StatusBar barStyle="dark-content" />
      <AppContent />
    </SafeAreaProvider>
  );
}

function AppContent() {
  const insets = useSafeAreaInsets();
  const native = NativeRingControl;
  const [config, setConfig] = useState<PersistedConfig>(emptyConfig);
  const [selectedAddress, setSelectedAddress] = useState('');
  const [activeAddress, setActiveAddress] = useState('');
  const [connection, setConnection] = useState<ConnectionState>('IDLE');
  const [status, setStatus] = useState('尚未连接戒指');
  const [devices, setDevices] = useState<Record<string, DeviceItem>>({});
  const [accessibility, setAccessibility] = useState(false);
  const [busy, setBusy] = useState(false);
  const [logs, setLogs] = useState<string[]>([]);
  const [editing, setEditing] = useState<Gesture | null>(null);
  const [previewing, setPreviewing] = useState(false);

  const controllerRef = useRef<RingController | null>(null);
  const configRef = useRef(config);
  const activeAddressRef = useRef(activeAddress);
  const editingRef = useRef<Gesture | null>(null);
  const previewingRef = useRef(false);
  const busyRef = useRef(false);
  const blankBinding = useMemo(emptyBinding, []);
  const emptyRing = useMemo(defaultRingConfig, []);
  const currentRing = (selectedAddress && config.rings[selectedAddress]) || emptyRing;
  const ready = connection === 'READY' && activeAddress !== '';

  const appendLog = useCallback((message: string) => {
    const time = new Date().toTimeString().slice(0, 8);
    setLogs(previous => [`${time}  ${message}`, ...previous].slice(0, 100));
  }, []);

  const commitConfig = useCallback((next: PersistedConfig) => {
    configRef.current = next;
    setConfig(next);
    native?.saveConfiguration(JSON.stringify(next));
  }, [native]);

  const updateRing = useCallback((address: string, update: (ring: RingConfig) => RingConfig) => {
    if (!address) return;
    const previous = configRef.current;
    const next: PersistedConfig = {
      ...previous,
      rings: {
        ...previous.rings,
        [address]: update(previous.rings[address] ?? defaultRingConfig()),
      },
    };
    commitConfig(next);
  }, [commitConfig]);

  const handleGesture = useCallback((gesture: Gesture) => {
    const address = activeAddressRef.current;
    const ring = configRef.current.rings[address];
    appendLog(`识别到 ${GestureLabels[gesture]}（${gesture}）`);
    if (previewingRef.current || editingRef.current !== null) {
      appendLog('预览模式：仅识别手势，不执行绑定动作');
      return;
    }
    if (busyRef.current) {
      appendLog('正在切换或核对戒指模式，已忽略本次动作');
      return;
    }
    if (!address || !ring?.customEnabled) {
      appendLog('当前戒指未启用动作执行，仅记录识别结果');
      return;
    }
    const binding = ring.bindings[gesture] ?? emptyBinding();
    if (binding.action === 'VIBRATE_RING') {
      controllerRef.current?.findRing().catch(error => appendLog(`震动失败：${String(error)}`));
      return;
    }
    native?.executeAction(JSON.stringify({...binding, gesture}));
  }, [appendLog, native]);

  const changePreviewing = useCallback((value: boolean) => {
    previewingRef.current = value;
    setPreviewing(value);
  }, []);

  const changeEditing = useCallback((value: Gesture | null) => {
    editingRef.current = value;
    setEditing(value);
  }, []);

  useEffect(() => {
    activeAddressRef.current = activeAddress;
  }, [activeAddress]);

  useEffect(() => {
    if (!native) {
      appendLog('原生模块未加载，请使用重新构建的 APK，而不是仅刷新旧 JS');
      return;
    }
    const initial = parseConfig(native.getConfiguration());
    configRef.current = initial;
    setConfig(initial);
    setSelectedAddress(initial.lastAddress);
    setAccessibility(native.isAccessibilityEnabled());
    const controller = new RingController(native, {
      onState: (state, detail, address) => {
        setConnection(state);
        setStatus(detail);
        if (state === 'READY' && address) {
          activeAddressRef.current = address;
          setSelectedAddress(address);
          setActiveAddress(address);
          if (configRef.current.lastAddress !== address) {
            commitConfig({...configRef.current, lastAddress: address});
          }
          const saved = configRef.current.rings[address];
          controller.readModeForReconcile().then(mode => {
            if (saved?.customEnabled && mode !== EVENT_MODE) {
              updateRing(address, ring => ({...ring, customEnabled: false, previousMode: null}));
              appendLog('配置与戒指实际模式不一致，已停用动作执行；请重新开启');
            }
          }).catch(error => appendLog(`连接后模式核对失败：${String(error)}`));
        } else if (state !== 'READY') {
          activeAddressRef.current = '';
          setActiveAddress('');
        }
      },
      onDevice: device => {
        if (hasDisplayableDeviceName(device.name)) {
          setDevices(previous => ({...previous, [device.address]: device}));
        }
      },
      onLog: appendLog,
      onGesture: handleGesture,
      onAccessibility: setAccessibility,
      onBusy: value => {
        busyRef.current = value;
        setBusy(value);
      },
    });
    controllerRef.current = controller;
    controller.start();
    const appState = AppState.addEventListener('change', state => {
      if (state === 'active') setAccessibility(native.isAccessibilityEnabled());
    });
    return () => {
      appState.remove();
      controller.dispose();
      controllerRef.current = null;
    };
  }, [appendLog, commitConfig, handleGesture, native, updateRing]);

  const ensurePermissionsAndScan = async () => {
    if (!native) return;
    try {
      if (Platform.OS === 'android') {
        const permissions = Number(Platform.Version) >= 31
          ? [PermissionsAndroid.PERMISSIONS.BLUETOOTH_SCAN, PermissionsAndroid.PERMISSIONS.BLUETOOTH_CONNECT]
          : [PermissionsAndroid.PERMISSIONS.ACCESS_FINE_LOCATION];
        const result = await PermissionsAndroid.requestMultiple(permissions);
        if (!Object.values(result).every(value => value === PermissionsAndroid.RESULTS.GRANTED)) {
          Alert.alert('需要蓝牙权限', '请允许附近设备权限；Android 11 及更早版本还需要定位权限和系统定位。');
          return;
        }
      }
      setDevices({});
      controllerRef.current?.startScan();
    } catch (error) {
      appendLog(`权限请求失败：${String(error)}`);
    }
  };

  const changeCustomMode = async (enabling: boolean) => {
    const controller = controllerRef.current;
    const address = activeAddressRef.current;
    if (!controller || !ready || busyRef.current || !address) return;
    const ringConfig = configRef.current.rings[address] ?? defaultRingConfig();
    try {
      const previousMode = await controller.setCustomMode(
        enabling,
        ringConfig.previousMode,
        mode => updateRing(address, ring => ({...ring, previousMode: mode})),
      );
      updateRing(address, ring => ({
        ...ring,
        customEnabled: enabling,
        previousMode: enabling ? previousMode : null,
      }));
    } catch (error) {
      appendLog(`切换手势模式失败：${String(error)}`);
      Alert.alert('切换失败', '请保持戒指靠近并重试；连续操作前可断开后重新连接。');
    }
  };

  const testBinding = (binding: ActionBinding) => {
    if (binding.action === 'VIBRATE_RING') {
      controllerRef.current?.findRing().catch(error => appendLog(`震动失败：${String(error)}`));
    } else {
      native?.executeAction(JSON.stringify({...binding, gesture: editing}));
    }
  };

  const sortedDevices = Object.values(devices).sort((a, b) => {
    const source = a.source.localeCompare(b.source);
    return source || a.name.localeCompare(b.name);
  });

  return (
    <View style={[styles.container, {paddingTop: insets.top, paddingBottom: insets.bottom}]}>
      <ScrollView contentContainerStyle={styles.content}>
        <Text style={styles.title}>YAXleaptic</Text>
        <Text style={styles.subtitle}>戒指手势 → 本机动作 · 原型 0.1.0</Text>
        <Text style={styles.package}>yet.another.xleaptic</Text>

        <View style={styles.statusCard}>
          <Text style={styles.statusTitle}>{ready ? '戒指已连接' : '戒指未就绪'}</Text>
          <Text style={styles.statusDetail}>{status}</Text>
          {selectedAddress ? <Text style={styles.address}>{selectedAddress}</Text> : null}
        </View>

        <View style={styles.buttonRow}>
          <Pressable style={styles.primaryButton} onPress={ensurePermissionsAndScan}>
            <Text style={styles.primaryText}>{connection === 'SCANNING' ? '重新扫描' : '扫描戒指'}</Text>
          </Pressable>
          <Pressable
            style={[styles.secondaryButton, !ready && styles.disabled]}
            disabled={!ready}
            onPress={() => controllerRef.current?.disconnect()}>
            <Text>断开</Text>
          </Pressable>
        </View>

        {connection !== 'READY' && sortedDevices.length > 0 && (
          <View style={styles.section}>
            <Text style={styles.sectionTitle}>发现的设备</Text>
            {sortedDevices.map(device => (
              <Pressable
                key={device.address}
                style={styles.device}
                onPress={() => {
                  setSelectedAddress(device.address);
                  controllerRef.current?.connect(device.address);
                }}>
                <Text style={styles.deviceName}>{device.name || '未命名蓝牙设备'}</Text>
                <Text style={styles.deviceDetail}>
                  {device.address} · {device.source}{device.rssi === null ? '' : ` · ${device.rssi} dBm`}
                </Text>
              </Pressable>
            ))}
          </View>
        )}

        <View style={styles.section}>
          <Text style={styles.sectionTitle}>无障碍控制</Text>
          <Text style={styles.description}>
            {accessibility ? 'YAX 手势控制已开启' : '点按、滑屏和跨应用打开应用前，需要开启此服务。'}
          </Text>
          <Pressable style={styles.secondaryWideButton} onPress={() => native?.openAccessibilitySettings()}>
            <Text>{accessibility ? '查看系统无障碍设置' : '开启无障碍服务'}</Text>
          </Pressable>
        </View>

        <View style={styles.section}>
          {(!currentRing.customEnabled && currentRing.previousMode !== null) && (
            <Pressable
              style={styles.secondaryWideButton}
              disabled={!ready || busy}
              onPress={() => changeCustomMode(false)}>
              <Text>上次切换未确认 · 恢复原触控模式</Text>
            </Pressable>
          )}
          <View style={styles.switchRow}>
            <View style={styles.switchText}>
              <Text style={styles.sectionTitle}>自定义手势与动作</Text>
              <Text style={styles.description}>
                {busy ? '正在写入并回读戒指模式…' : '启用后，手势才会执行下方绑定。'}
              </Text>
            </View>
            <Switch
              value={currentRing.customEnabled}
              disabled={!ready || busy || (!currentRing.customEnabled && currentRing.previousMode !== null)}
              onValueChange={() => changeCustomMode(!currentRing.customEnabled)}
              trackColor={{false: '#b8c0ba', true: '#6aad88'}}
            />
          </View>
          {Gestures.map(gesture => {
            const binding = currentRing.bindings[gesture] ?? blankBinding;
            return (
              <Pressable key={gesture} style={styles.gestureRow} onPress={() => changeEditing(gesture)}>
                <Text style={styles.gestureName}>{GestureLabels[gesture]}</Text>
                <Text style={styles.bindingName}>{binding.label || ActionLabels[binding.action]}</Text>
              </Pressable>
            );
          })}
          <Pressable
            style={[styles.secondaryWideButton, previewing && styles.previewButton]}
            onPress={() => changePreviewing(!previewing)}>
            <Text>{previewing ? '关闭预览并允许执行动作' : '预览手势（不执行动作）'}</Text>
          </Pressable>
          <Text style={styles.hint}>
            预览开启或编辑绑定期间，真实戒指手势只写入日志。关闭预览后才会执行绑定动作。
          </Text>
          <Text style={styles.hint}>
            单击会等待 450ms 以区分双击/三击。戒指连续 5 分钟无触控可能休眠，请先双击触控区唤醒，再做出目标手势。
          </Text>
        </View>

        <View style={styles.section}>
          <View style={styles.logHeader}>
            <Text style={styles.sectionTitle}>运行日志</Text>
            <Pressable onPress={() => setLogs([])}><Text style={styles.clear}>清空</Text></Pressable>
          </View>
          {logs.length === 0 ? <Text style={styles.hint}>暂无日志</Text> : logs.map((log, index) => (
            <Text key={`${index}-${log}`} style={styles.log}>{log}</Text>
          ))}
        </View>
        <Text style={styles.footerText}>
          原型只保证 App 进程存活时工作；进程被系统结束后请重新打开。两个包同时启用手势可能重复执行，请只启用一个。
        </Text>
      </ScrollView>

      <ActionEditor
        gesture={editing}
        binding={editing ? currentRing.bindings[editing] ?? blankBinding : null}
        onClose={() => changeEditing(null)}
        onTest={testBinding}
        onSave={binding => {
          if (editing && selectedAddress) {
            updateRing(selectedAddress, ring => ({
              ...ring,
              bindings: {...ring.bindings, [editing]: binding},
            }));
          } else {
            appendLog('请先连接并选择一枚戒指，再保存手势绑定');
          }
          changeEditing(null);
        }}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  container: {flex: 1, backgroundColor: '#f7f5ef'},
  content: {padding: 18, paddingBottom: 36, gap: 14},
  title: {fontSize: 32, fontWeight: '800', color: '#183d32'},
  subtitle: {fontSize: 16, color: '#49665a', marginTop: -10},
  package: {fontSize: 12, color: '#829088', marginTop: -12},
  statusCard: {backgroundColor: '#1e5140', borderRadius: 18, padding: 18, gap: 5},
  statusTitle: {fontSize: 22, fontWeight: '700', color: '#ffffff'},
  statusDetail: {fontSize: 15, color: '#d4e8dc', lineHeight: 21},
  address: {fontSize: 12, color: '#b8d3c5', marginTop: 4},
  buttonRow: {flexDirection: 'row', gap: 10},
  primaryButton: {flex: 1, backgroundColor: '#21634d', borderRadius: 12, padding: 14, alignItems: 'center'},
  primaryText: {color: '#ffffff', fontWeight: '700'},
  secondaryButton: {backgroundColor: '#e1e8e2', borderRadius: 12, padding: 14, alignItems: 'center', minWidth: 90},
  secondaryWideButton: {backgroundColor: '#e1e8e2', borderRadius: 12, padding: 13, alignItems: 'center'},
  previewButton: {backgroundColor: '#cfe8d8'},
  disabled: {opacity: 0.4},
  section: {backgroundColor: '#ffffff', borderRadius: 16, padding: 14, gap: 9},
  sectionTitle: {fontSize: 18, fontWeight: '700', color: '#213e33'},
  description: {fontSize: 14, color: '#61756a', lineHeight: 20},
  device: {padding: 12, borderRadius: 10, backgroundColor: '#edf3ee'},
  deviceName: {fontSize: 16, fontWeight: '600', color: '#253e34'},
  deviceDetail: {fontSize: 12, color: '#65776d', marginTop: 4},
  switchRow: {flexDirection: 'row', alignItems: 'center', gap: 12},
  switchText: {flex: 1, gap: 4},
  gestureRow: {flexDirection: 'row', alignItems: 'center', padding: 13, borderRadius: 10,
    backgroundColor: '#f2f5f1', gap: 12},
  gestureName: {width: 52, fontSize: 16, fontWeight: '700', color: '#28493b'},
  bindingName: {flex: 1, fontSize: 14, color: '#52695d'},
  hint: {fontSize: 13, color: '#73837a', lineHeight: 20},
  logHeader: {flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center'},
  clear: {color: '#33785b'},
  log: {fontSize: 12, color: '#455d51', lineHeight: 19, fontFamily: 'monospace'},
  footerText: {fontSize: 12, color: '#7d8a82', lineHeight: 19, textAlign: 'center'},
});

export default App;
