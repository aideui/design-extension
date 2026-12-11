import { createElement } from 'react';

// Palette previews are static, so AI answers render as plain text instead of bundling the markdown pipeline.
export function Streamdown({ className, children }) {
  return createElement('div', { className, style: { whiteSpace: 'pre-wrap' } }, children);
}

export function Block({ content }) {
  return createElement('div', null, content);
}
