import {useEffect, useState} from 'react';
import {
  Alert,
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import {useSafeAreaInsets} from 'react-native-safe-area-context';
import NativeRingControl from '../native/NativeRingControl';
import {
  ActionLabels,
  Actions,
  ActionType,
  emptyBinding,
  Gesture,
  GestureLabels,
} from '../core/protocol';
import type {ActionBinding} from '../core/protocol';

interface AppInfo {
  packageName: string;
  label: string;
}

interface Props {
  gesture: Gesture | null;
  binding: ActionBinding | null;
  onClose: () => void;
  onSave: (binding: ActionBinding) => void;
  onTest: (binding: ActionBinding) => void;
}

export function ActionEditor({gesture, binding, onClose, onSave, onTest}: Props) {
  const insets = useSafeAreaInsets();
  const [draft, setDraft] = useState<ActionBinding>(emptyBinding());
  const [apps, setApps] = useState<AppInfo[]>([]);
  const [xText, setXText] = useState('50');
  const [yText, setYText] = useState('50');

  useEffect(() => {
    const initial = binding ?? emptyBinding();
    setDraft(initial);
    setXText(String(initial.x));
    setYText(String(initial.y));
    setApps([]);
  }, [gesture, binding]);

  if (!gesture) return null;

  const chooseAction = (action: ActionType) => {
    setDraft(previous => ({...previous, action, argument: '', label: ''}));
    if (action !== 'LAUNCH' && action !== 'SHUTTER') {
      setApps([]);
      return;
    }
    try {
      const raw = NativeRingControl?.listApplications(action === 'SHUTTER') ?? '[]';
      setApps(JSON.parse(raw) as AppInfo[]);
    } catch (error) {
      Alert.alert('无法读取应用列表', String(error));
    }
  };

  const validate = (): ActionBinding | null => {
    if ((draft.action === 'LAUNCH' || draft.action === 'SHUTTER' || draft.action === 'BROADCAST') &&
      !draft.argument.trim()) {
      Alert.alert('还差一点', draft.action === 'BROADCAST' ? '请填写接收方包名' : '请选择目标应用');
      return null;
    }
    const x = Number(xText);
    const y = Number(yText);
    if (!xText.trim() || !yText.trim()) {
      Alert.alert('坐标无效', '横向和纵向位置都不能留空');
      return null;
    }
    if (!Number.isInteger(x) || !Number.isInteger(y) || x < 0 || x > 100 || y < 0 || y > 100) {
      Alert.alert('坐标无效', '横向和纵向位置都必须是 0–100 的整数');
      return null;
    }
    return {...draft, x, y};
  };

  return (
    <Modal visible animationType="slide" onRequestClose={onClose}>
      <View style={[styles.container, {paddingTop: insets.top}]}>
        <Text style={styles.title}>{GestureLabels[gesture]} · 选择动作</Text>
        <ScrollView style={styles.scroll} contentContainerStyle={styles.content}>
          <Text style={styles.previewHint}>
            编辑期间，真实戒指手势仅预览、不执行绑定；下方“测试动作”仍会执行当前草稿。
          </Text>
          <View style={styles.actions}>
            {Actions.map(action => (
              <Pressable
                key={action}
                style={[styles.action, draft.action === action && styles.actionSelected]}
                onPress={() => chooseAction(action)}>
                <Text style={draft.action === action ? styles.selectedText : styles.actionText}>
                  {ActionLabels[action]}
                </Text>
              </Pressable>
            ))}
          </View>

          {(draft.action === 'LAUNCH' || draft.action === 'SHUTTER') && (
            <View style={styles.section}>
              <Text style={styles.sectionTitle}>
                {draft.action === 'SHUTTER' ? '选择相机应用（先打开取景界面再测试）' : '选择要打开的应用'}
              </Text>
              {apps.length === 0 ? <Text style={styles.hint}>正在读取或没有可用应用</Text> : null}
              {apps.map(app => (
                <Pressable
                  key={app.packageName}
                  style={[styles.app, draft.argument === app.packageName && styles.appSelected]}
                  onPress={() => setDraft(previous => ({
                    ...previous,
                    argument: app.packageName,
                    label: `${draft.action === 'SHUTTER' ? '快门' : '打开'} · ${app.label}`,
                  }))}>
                  <Text style={styles.appName}>{app.label}</Text>
                  <Text style={styles.packageName}>{app.packageName}</Text>
                </Pressable>
              ))}
            </View>
          )}

          {draft.action === 'BROADCAST' && (
            <View style={styles.section}>
              <Text style={styles.sectionTitle}>接收方应用包名</Text>
              <TextInput
                style={styles.input}
                value={draft.argument}
                onChangeText={argument => setDraft(previous => ({...previous, argument}))}
                placeholder="例如 com.example.automation"
                autoCapitalize="none"
                autoCorrect={false}
              />
              <Text style={styles.hint}>
                广播 action：yet.another.xleaptic.action.RING_GESTURE；字符串参数 gesture 为手势英文名。
              </Text>
            </View>
          )}

          {(draft.action === 'TAP' || draft.action === 'SHUTTER') && (
            <View style={styles.section}>
              <Text style={styles.sectionTitle}>点按位置（相对当前屏幕左上角）</Text>
              <View style={styles.coordinateRow}>
                <TextInput
                  style={styles.coordinate}
                  value={xText}
                  onChangeText={setXText}
                  keyboardType="number-pad"
                  placeholder="横向 %"
                />
                <TextInput
                  style={styles.coordinate}
                  value={yText}
                  onChangeText={setYText}
                  keyboardType="number-pad"
                  placeholder="纵向 %"
                />
              </View>
              <Text style={styles.hint}>50 / 50 是屏幕中心；更换方向或相机布局后要重新校准。</Text>
            </View>
          )}
        </ScrollView>
        <View style={[styles.footer, {paddingBottom: Math.max(insets.bottom, 12)}]}>
          <Pressable style={styles.secondaryButton} onPress={onClose}><Text>取消</Text></Pressable>
          <Pressable style={styles.secondaryButton} onPress={() => {
            const valid = validate();
            if (valid) onTest(valid);
          }}><Text>测试动作</Text></Pressable>
          <Pressable style={styles.primaryButton} onPress={() => {
            const valid = validate();
            if (valid) onSave(valid);
          }}><Text style={styles.primaryText}>保存绑定</Text></Pressable>
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  container: {flex: 1, backgroundColor: '#f7f5ef'},
  title: {fontSize: 24, fontWeight: '700', color: '#183d32', padding: 20},
  scroll: {flex: 1},
  content: {paddingHorizontal: 16, paddingBottom: 20},
  actions: {gap: 8},
  action: {padding: 14, borderRadius: 12, backgroundColor: '#ffffff'},
  actionSelected: {backgroundColor: '#cfe8d8'},
  actionText: {color: '#253c34', fontSize: 16},
  selectedText: {color: '#123c2c', fontSize: 16, fontWeight: '700'},
  section: {marginTop: 18, gap: 8},
  sectionTitle: {fontSize: 16, fontWeight: '600', color: '#183d32'},
  hint: {color: '#63776e', lineHeight: 20},
  previewHint: {color: '#49665a', lineHeight: 20, marginBottom: 12},
  app: {padding: 12, borderRadius: 10, backgroundColor: '#ffffff'},
  appSelected: {backgroundColor: '#dcefe3'},
  appName: {fontSize: 16, color: '#213a31'},
  packageName: {fontSize: 12, color: '#6c7a73', marginTop: 3},
  input: {backgroundColor: '#ffffff', borderRadius: 10, padding: 12, color: '#172c25'},
  coordinateRow: {flexDirection: 'row', gap: 12},
  coordinate: {flex: 1, backgroundColor: '#ffffff', borderRadius: 10, padding: 12, color: '#172c25'},
  footer: {flexDirection: 'row', gap: 8, padding: 12, backgroundColor: '#ffffff'},
  secondaryButton: {flex: 1, alignItems: 'center', justifyContent: 'center', padding: 12},
  primaryButton: {flex: 1.2, alignItems: 'center', justifyContent: 'center', padding: 12,
    borderRadius: 12, backgroundColor: '#21634d'},
  primaryText: {color: '#ffffff', fontWeight: '700'},
});
