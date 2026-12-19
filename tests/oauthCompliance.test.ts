import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { NewsletterAppView } from '../src/ui/appView';

afterEach(() => {
  document.body.innerHTML = '';
});

describe('Google OAuth brand & restricted-scope verification compliance', () => {
  it('pre-renders app name, purpose, and crawlable Privacy Policy & Terms links in index.html for non-JS crawlers', () => {
    const rawIndex = readFileSync(join(process.cwd(), 'index.html'), 'utf8');
    const doc = new DOMParser().parseFromString(rawIndex, 'text/html');

    expect(doc.title).toBe('Sift');
    expect(doc.querySelector('h1')?.textContent?.trim()).toBe('Sift');
    expect(doc.body.textContent).toContain('newsletter feed reader');

    const privacyLink = doc.querySelector<HTMLAnchorElement>('a[href="/privacy.html"]');
    const termsLink = doc.querySelector<HTMLAnchorElement>('a[href="/terms.html"]');
    expect(privacyLink?.textContent).toContain('Privacy Policy');
    expect(termsLink?.textContent).toContain('Terms of Service');
  });

  it('renders a Google-branded Sign in with Google button and legal footer links on the live sign-in screen', () => {
    const root = document.createElement('div');
    document.body.appendChild(root);
    const view = new NewsletterAppView(root);
    view.mount();

    const signInBtn = root.querySelector<HTMLButtonElement>('#btn-google-signin');
    expect(signInBtn).not.toBeNull();
    expect(signInBtn?.classList.contains('btn-google-signin')).toBe(true);
    expect(signInBtn?.textContent?.trim()).toBe('Sign in with Google');
    expect(signInBtn?.querySelector('svg.google-g-icon')).not.toBeNull();

    expect(root.querySelector('a[href="/privacy.html"]')?.textContent).toBe('Privacy Policy');
    expect(root.querySelector('a[href="/terms.html"]')?.textContent).toBe('Terms of Service');

    view.destroy();
  });

  it('ships static Privacy Policy (with Google Limited Use disclosure) and Terms of Service pages', () => {
    const privacyHtml = readFileSync(join(process.cwd(), 'public', 'privacy.html'), 'utf8');
    const termsHtml = readFileSync(join(process.cwd(), 'public', 'terms.html'), 'utf8');

    const privacyDoc = new DOMParser().parseFromString(privacyHtml, 'text/html');
    expect(privacyDoc.querySelector('h1')?.textContent).toBe('Sift Privacy Policy');
    expect(privacyHtml).toContain('https://sift.eamonn.org/');
    expect(privacyHtml).toContain('https://www.googleapis.com/auth/gmail.modify');
    expect(privacyHtml).toContain('https://developers.google.com/terms/api-services-user-data-policy');
    expect(privacyHtml).toContain('Limited Use requirements');
    expect(privacyHtml).toContain('e@obrain.com');
    expect(privacyHtml).not.toMatch(/\[TODO|YOUR_DOMAIN|PLACEHOLDER/i);

    const termsDoc = new DOMParser().parseFromString(termsHtml, 'text/html');
    expect(termsDoc.querySelector('h1')?.textContent).toBe('Sift Terms of Service');
    expect(termsHtml).toContain('https://sift.eamonn.org/');
    expect(termsHtml).toContain('e@obrain.com');
  });

  it('provides a valid 120x120 PNG app logo (< 1 MB) for Google Cloud Console OAuth Branding', () => {
    const iconPath = join(process.cwd(), 'public', 'icon-120.png');
    const stat = statSync(iconPath);
    expect(stat.size).toBeGreaterThan(200);
    expect(stat.size).toBeLessThan(1_000_000);

    const buf = readFileSync(iconPath);
    // PNG magic bytes: 89 50 4E 47 0D 0A 1A 0A, followed by IHDR width & height at bytes 16..23
    expect(buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))).toBe(true);
    expect(buf.readUInt32BE(16)).toBe(120);
    expect(buf.readUInt32BE(20)).toBe(120);
  });

  it('enforces an app-level Content-Security-Policy in netlify.toml restricting connect-src to self and Google APIs', () => {
    const netlifyToml = readFileSync(join(process.cwd(), 'netlify.toml'), 'utf8');
    expect(netlifyToml).toContain('Content-Security-Policy');
    const connectMatch = /connect-src\s+([^;"]+)/.exec(netlifyToml);
    expect(connectMatch).not.toBeNull();
    const allowedConnectOrigins = connectMatch![1].trim().split(/\s+/).sort();
    expect(allowedConnectOrigins).toEqual([
      "'self'",
      'https://accounts.google.com',
      'https://gmail.googleapis.com',
      'https://oauth2.googleapis.com',
    ]);
  });
});
