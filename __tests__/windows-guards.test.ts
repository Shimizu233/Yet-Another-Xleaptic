/*
 * 连接状态闸门（windows/lib/guards.ts）：防止重复 connect、已连接时 stopScan 掉状态。
 */
import {
  canConnect,
  canScan,
  canStopScan,
  explainConnectBlock,
  explainScanBlock,
  explainStopScanBlock,
} from '../windows/lib/guards';
import type {ConnectionState} from '../src/native/events';

const STATES: ConnectionState[] = ['IDLE', 'SCANNING', 'CONNECTING', 'READY'];

describe('desktop connection guards', () => {
  it('allows scanning only when idle or already scanning', () => {
    expect(STATES.filter(canScan)).toEqual(['IDLE', 'SCANNING']);
    expect(explainScanBlock('READY')).toMatch(/先断开/);
    expect(explainScanBlock('CONNECTING')).toMatch(/稍候/);
    expect(explainScanBlock('IDLE')).toBeNull();
    expect(explainScanBlock('SCANNING')).toBeNull();
  });

  it('allows stopScan only while scanning', () => {
    expect(STATES.filter(canStopScan)).toEqual(['SCANNING']);
    expect(explainStopScanBlock('READY')).toMatch(/没有正在进行的扫描/);
    expect(explainStopScanBlock('SCANNING')).toBeNull();
  });

  it('refuses a second connect while connecting or connected', () => {
    expect(STATES.filter(canConnect)).toEqual(['IDLE', 'SCANNING']);
    expect(explainConnectBlock('READY')).toMatch(/已经连接/);
    expect(explainConnectBlock('CONNECTING')).toMatch(/正在连接/);
    expect(explainConnectBlock('SCANNING')).toBeNull();
  });
});
