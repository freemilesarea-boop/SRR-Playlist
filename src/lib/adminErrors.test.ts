import { describe, expect, it } from 'vitest';
import { classifyAdminError } from './adminErrors';

describe('classifyAdminError', () => {
  it('statement timeout(57014) 은 timeout 으로 분류한다', () => {
    const e = { code: '57014', message: 'canceling statement due to statement timeout' };
    expect(classifyAdminError(e).kind).toBe('timeout');
  });

  it('코드 없이 메시지만 와도 timeout 으로 분류한다', () => {
    expect(classifyAdminError({ message: 'canceling statement due to statement timeout' }).kind).toBe('timeout');
  });

  it('다른 PG 코드는 여전히 unknown', () => {
    expect(classifyAdminError({ code: '42702', message: 'column reference "id" is ambiguous' }).kind).toBe('unknown');
  });

  it('권한 오류는 permission', () => {
    expect(classifyAdminError({ code: '42501', message: 'permission denied' }).kind).toBe('permission');
  });
});
