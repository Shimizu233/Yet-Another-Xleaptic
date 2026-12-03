import type {TurboModule} from 'react-native';
import {TurboModuleRegistry} from 'react-native';

export interface Spec extends TurboModule {
  startScan(): void;
  stopScan(): void;
  connect(address: string): void;
  disconnect(): void;
  getState(): string;
  writeCommand(requestId: number, dataBase64: string, serial: boolean): void;
  executeAction(actionJson: string): void;
  listApplications(cameraOnly: boolean): string;
  saveConfiguration(json: string): void;
  getConfiguration(): string;
  isAccessibilityEnabled(): boolean;
  openAccessibilitySettings(): void;
}

export default TurboModuleRegistry.get<Spec>('RingControl');
