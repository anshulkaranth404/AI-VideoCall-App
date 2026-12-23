import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it } from 'vitest';
import { LandingPage } from '../src/pages/LandingPage';
import { ThemeProvider } from '../src/theme/ThemeContext';

const frontendRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

describe('REQ-3 / REQ-10: Business-focused editorial landing page (/)', () => {
  it('REQ-3: emphasizes business collaboration outcomes and Join Meeting CTA without technical specs', async () => {
    const htmlRaw = await fs.readFile(path.join(frontendRoot, 'index.html'), 'utf8');
    expect(htmlRaw).toMatch(/<title>[^<]*Aether Call[^<]*<\/title>/i);
    expect(htmlRaw).not.toMatch(/<title>[^<]*MediaSoup[^<]*<\/title>/i);

    render(
      <ThemeProvider>
        <MemoryRouter initialEntries={['/']}>
          <LandingPage />
        </MemoryRouter>
      </ThemeProvider>,
    );

    const page = screen.getByTestId('landing-page');
    expect(page).toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 1 })).toBeInTheDocument();

    const text = page.textContent ?? '';
    expect(text).toMatch(/client/i);
    expect(text).toMatch(/interview/i);
    expect(text).toMatch(/noise/i);
    expect(text).toMatch(/AI/i);
    expect(text).toMatch(/browser/i);

    const forbiddenTechTerms = [
      /GTCRN/i,
      /Silero VAD/i,
      /MediaSoup/i,
      /\bSFU\b/i,
      /AudioWorklet/i,
      /\bWASM\b/i,
      /\bSIMD\b/i,
      /\bVP8\b/i,
      /\bOpus\b/i,
      /PlainTransports?/i,
      /WebRTC/i,
      /\b1 fps\b/i,
      /extended thinking/i,
      /No Barge-In/i,
    ];
    for (const pattern of forbiddenTechTerms) {
      expect(text).not.toMatch(pattern);
    }

    expect(text).not.toMatch(/Executive Video Collaboration/i);
    expect(text).not.toMatch(/On-Demand AI Teammate/i);
    expect(text).not.toMatch(/Instant browser access/i);
    expect(text).not.toMatch(/No downloads required/i);
    expect(text).not.toMatch(/Client Presentations/);
    expect(text).not.toMatch(/Structured Interviews/);
    expect(text).not.toMatch(/Product & Design Reviews/);
    expect(text).not.toMatch(/Executive Briefings/);

    const newMeetingButtons = screen.getAllByRole('button', { name: /new meeting/i });
    expect(newMeetingButtons.length).toBeGreaterThanOrEqual(1);
    expect(screen.getByLabelText(/room code or link/i)).toBeInTheDocument();
  });
});
