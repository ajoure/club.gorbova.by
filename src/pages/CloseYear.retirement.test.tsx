import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import type { TrainingModule } from '@/hooks/useTrainingModules';
import Learning from './Learning';
import CloseYear from './CloseYear';

const mock = vi.hoisted(() => ({
  modules: [] as TrainingModule[],
  fetchLessons: vi.fn(async () => {}),
}));
const productId = '73c29914-63a3-4f4f-ac42-9f5287e58696';
vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => ({ user: { id: 'synthetic-user' } }) }));
vi.mock('@/hooks/useTrainingModules', () => ({ useTrainingModules: () => ({ modules: mock.modules, loading: false }) }));
vi.mock('@/components/layout/DashboardLayout', () => ({ DashboardLayout: ({ children }: { children: React.ReactNode }) => <>{children}</> }));
vi.mock('@/components/course/CourseHeader', () => ({ CourseHeader: () => null }));
vi.mock('@/components/course/CourseFooter', () => ({ CourseFooter: () => null }));
vi.mock('@/hooks/useLibraryLessons', () => ({ useLibraryLessons: () => ({
  fetchLessonsForModules: mock.fetchLessons, getLessons: () => [], isLoading: () => false, hasError: () => false,
}) }));
vi.mock('@/integrations/supabase/client', () => ({ supabase: { from: () => ({ select: () => ({
  eq: async () => ({ data: [], error: null }),
  in: async () => ({ data: [{ id: '73c29914-63a3-4f4f-ac42-9f5287e58696', name: 'ЗАКРОЙ ГОД' }], error: null }),
}) }) } }));
afterEach(cleanup);

function renderPage(path: string, access: boolean) {
  mock.modules = [{ id: 'synthetic-module', product_id: productId, slug: 'close-year', title: 'Материалы закрытия года',
    has_access: access, is_active: true, parent_module_id: null, menu_section_key: 'products',
    description: null, cover_image: null, icon: 'BookOpen', color_gradient: '', sort_order: 0,
    created_at: '', updated_at: '', display_layout: null, lesson_count: 5 }];
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={client}><MemoryRouter initialEntries={[path]}
    future={{ v7_startTransition: true, v7_relativeSplatPath: true }}><Routes>
      <Route path="/products" element={<Learning />} />
      <Route path="/close-year" element={<CloseYear />} />
      <Route path="/library/close-year" element={<h1>Материалы старого потока</h1>} />
    </Routes></MemoryRouter></QueryClientProvider>);
}

it.each([false, true])('old course has no sale card or price in the store (existing access=%s)', (access) => {
  renderPage('/products', access);
  expect(screen.queryByText('ЗАКРОЙ ГОД')).not.toBeInTheDocument();
  expect(screen.queryByText('900 BYN')).not.toBeInTheDocument();
});

it('retirement preserves the purchased course in the real library table and its material route', async () => {
  renderPage('/products?tab=library', true);
  const course = await screen.findByText('ЗАКРОЙ ГОД');
  expect(screen.queryByText('Библиотека пуста')).not.toBeInTheDocument();
  fireEvent.click(course);
  expect(await screen.findByRole('heading', { name: 'Материалы старого потока' })).toBeInTheDocument();
});

it('retirement does not expose course materials without existing access', () => {
  renderPage('/products?tab=library', false);
  expect(screen.getByText('Библиотека пуста')).toBeInTheDocument();
  expect(screen.queryByText('ЗАКРОЙ ГОД')).not.toBeInTheDocument();
});

it('legacy landing is closed without checkout or preregistration, retaining the library link', () => {
  renderPage('/close-year', false);
  expect(screen.getByRole('heading', { name: 'Набор закрыт' })).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: /Оплатить|Записаться/ })).not.toBeInTheDocument();
  expect(screen.queryByText('900')).not.toBeInTheDocument();
  expect(screen.getByRole('link', { name: 'Открыть мою библиотеку' })).toHaveAttribute('href', '/products?tab=library');
});
