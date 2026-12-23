import '@testing-library/jest-dom/vitest';
import { cleanup } from '@testing-library/react';
import { afterEach } from 'vitest';

afterEach(() => {
  cleanup();
  try {
    window.localStorage?.clear?.();
  } catch {
    // Ignore storage access errors in restricted test cases
  }
  document.documentElement.classList.remove('dark');
  delete document.documentElement.dataset.theme;
});
