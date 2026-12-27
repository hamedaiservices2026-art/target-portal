import { describe, expect, it } from 'vitest';
import { ApiError } from '../../src/web/api';
import { deviceOf } from '../../src/web/device';
import { reportable } from '../../src/web/errorReport';

const O = 'https://app.test';
describe('screen errors', () => {
  it('reports the portal\'s own faults only', () => {
    expect(reportable(new TypeError('x is undefined'), `${O}/assets/a.js`, O)).toBe('TypeError: x is undefined');
    expect(reportable(new ApiError(500, {}), undefined, O)).toBeNull();
    expect(reportable(new TypeError('Failed to fetch'), undefined, O)).toBeNull();
    expect(reportable('Script error.', '', O)).toBeNull();
    expect(reportable(new Error('x'), 'chrome-extension://abc/x.js', O)).toBeNull();
  });
  it('names the device', () => {
    expect(deviceOf('Mozilla/5.0 (Windows NT 10.0) AppleWebKit/537.36 Chrome/140 Safari/537.36 Edg/140')).toBe('Edge · Windows');
    expect(deviceOf('Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Version/18 Safari/604.1')).toBe('Safari · iPhone');
    expect(deviceOf(null)).toBe('—');
  });
});
