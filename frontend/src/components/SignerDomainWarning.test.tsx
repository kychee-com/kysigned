/** #176 (spec 0.81.0, AC-324) — the warning links the provider's own FAQ steps, in a new tab. */
import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import { SignerDomainWarning } from './SignerDomainWarning';

describe('SignerDomainWarning — email signing may be off (#176)', () => {
  it('Google Workspace: names the provider and links /faq#email-setup-google in a new tab', () => {
    render(<SignerDomainWarning address="dana@gw.test" name="Dana" warnings={['dkim_may_be_off']} provider="google_workspace" />);
    expect(screen.getByText(/switched on in Google Workspace/)).toBeTruthy();
    const link = screen.getByRole('link', { name: 'How to fix this' });
    expect(link.getAttribute('href')).toBe('/faq#email-setup-google');
    expect(link.getAttribute('target')).toBe('_blank');
    expect(link.getAttribute('rel')).toContain('noopener');
  });
  it('Microsoft 365: links /faq#email-setup-microsoft', () => {
    render(<SignerDomainWarning address="a@ms.test" name="" warnings={['no_sender_protection', 'dkim_may_be_off']} provider="microsoft_365" />);
    expect(screen.getByText(/doesn’t publish email security settings/)).toBeTruthy();
    expect(screen.getByRole('link', { name: 'How to fix this' }).getAttribute('href')).toBe('/faq#email-setup-microsoft');
  });
  it('no link when the warning is absent', () => {
    render(<SignerDomainWarning address="a@x.test" name="A" warnings={['disposable']} />);
    expect(screen.queryByRole('link')).toBeNull();
  });
});
