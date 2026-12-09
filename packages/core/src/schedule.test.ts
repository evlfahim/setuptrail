import { describe, expect, it } from 'vitest';
import { scheduleEntry } from './schedule.js';

describe('scheduleEntry — cron', () => {
  it('emits the default 09:00 daily crontab line', () => {
    const entry = scheduleEntry({
      scheduler: 'cron',
      trailPath: '/usr/local/bin/trail',
      repoDir: '/home/dev/myrepo',
    });
    expect(entry.scheduler).toBe('cron');
    expect(entry.text).toBe(
      '0 9 * * * cd /home/dev/myrepo && /usr/local/bin/trail verify --json ' +
        '>> /home/dev/myrepo/.setuptrail/verify.log 2>&1',
    );
    expect(entry.instructions).toContain('crontab -e');
  });

  it('honours custom time fields', () => {
    const entry = scheduleEntry({
      scheduler: 'cron',
      trailPath: 'trail',
      repoDir: '/repo',
      minute: 30,
      hour: 6,
      dayOfMonth: 1,
      month: 3,
      dayOfWeek: 5,
    });
    expect(entry.text.startsWith('30 6 1 3 5 ')).toBe(true);
  });

  it('rejects out-of-range cron fields', () => {
    expect(() =>
      scheduleEntry({
        scheduler: 'cron',
        trailPath: 'trail',
        repoDir: '/repo',
        minute: 60,
      }),
    ).toThrow(RangeError);
    expect(() =>
      scheduleEntry({
        scheduler: 'cron',
        trailPath: 'trail',
        repoDir: '/repo',
        hour: 24,
      }),
    ).toThrow(RangeError);
    expect(() =>
      scheduleEntry({
        scheduler: 'cron',
        trailPath: 'trail',
        repoDir: '/repo',
        dayOfWeek: 7,
      }),
    ).toThrow(RangeError);
  });
});

describe('scheduleEntry — launchd', () => {
  it('emits a StartInterval plist with the trail verify invocation', () => {
    const entry = scheduleEntry({
      scheduler: 'launchd',
      trailPath: '/usr/local/bin/trail',
      repoDir: '/Users/dev/myrepo',
    });
    expect(entry.scheduler).toBe('launchd');
    expect(entry.text).toContain('<key>Label</key>');
    expect(entry.text).toContain('<string>com.setuptrail.verify</string>');
    expect(entry.text).toContain('<string>/usr/local/bin/trail</string>');
    expect(entry.text).toContain('<string>verify</string>');
    expect(entry.text).toContain('<string>--json</string>');
    expect(entry.text).toContain('<key>WorkingDirectory</key>');
    expect(entry.text).toContain('<string>/Users/dev/myrepo</string>');
    expect(entry.text).toContain('<key>StartInterval</key>');
    expect(entry.text).toContain('<integer>86400</integer>');
    expect(entry.text).toContain(
      '<string>/Users/dev/myrepo/.setuptrail/verify.log</string>',
    );
    expect(entry.text).toContain('</plist>');
    expect(entry.instructions).toContain('launchctl load');
  });

  it('honours a custom label', () => {
    const entry = scheduleEntry({
      scheduler: 'launchd',
      trailPath: 'trail',
      repoDir: '/repo',
      label: 'com.acme.trail',
    });
    expect(entry.text).toContain('<string>com.acme.trail</string>');
    expect(entry.instructions).toContain('com.acme.trail.plist');
  });
});