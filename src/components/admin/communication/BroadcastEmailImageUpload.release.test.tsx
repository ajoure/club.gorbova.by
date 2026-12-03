import { render } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { BroadcastEmailImageUpload } from './BroadcastEmailImageUpload';
const permissions = vi.hoisted(() => vi.fn());
vi.mock('@/hooks/usePermissions', () => ({ usePermissions: permissions }));
vi.mock('@/integrations/supabase/client', () => ({ supabase: {} }));
it('keeps the unreleased uploader absent without mounting permissions or storage code', () => {
  const { container } = render(<BroadcastEmailImageUpload />);
  expect(container).toBeEmptyDOMElement();
  expect(permissions).not.toHaveBeenCalled();
});
