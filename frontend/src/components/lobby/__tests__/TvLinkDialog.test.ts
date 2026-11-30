import { describe, it, expect, beforeEach, vi } from 'vitest';
import { mount, flushPromises } from '@vue/test-utils';

const accessMock = vi.hoisted(() => ({
  createDisplayToken: vi.fn(),
}));
vi.mock('../../../services/tableAccessService', () => accessMock);
vi.mock('../../../services/clipboard', () => ({ copyToClipboard: vi.fn(async () => true) }));
vi.mock('../../../services/toast', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import TvLinkDialog from '../TvLinkDialog.vue';

const table = { _id: 'table-1', name: 'Mesa' } as never;

function mountDialog(open = true) {
  return mount(TvLinkDialog, {
    props: { open, table, canManage: true },
    global: {
      stubs: {
        BaseDialog: { template: '<div><slot /></div>' },
        Icon: true,
      },
    },
  });
}

describe('TvLinkDialog — link da TV', () => {
  beforeEach(() => {
    sessionStorage.clear();
    accessMock.createDisplayToken.mockReset();
    accessMock.createDisplayToken.mockResolvedValue({
      displayUrl: 'https://app/display/table-1#token=abc',
    });
  });

  it('reexibe o link guardado ao reabrir, sem rotacionar', async () => {
    sessionStorage.setItem('tod:displayUrl:table-1', 'https://app/display/table-1#token=old');
    const wrapper = mountDialog();
    await flushPromises();

    const input = wrapper.get('#tv-display-url');
    expect((input.element as HTMLInputElement).value).toBe(
      'https://app/display/table-1#token=old',
    );
    expect(accessMock.createDisplayToken).not.toHaveBeenCalled();

    await wrapper.setProps({ open: false });
    await wrapper.setProps({ open: true });
    expect((wrapper.get('#tv-display-url').element as HTMLInputElement).value).toBe(
      'https://app/display/table-1#token=old',
    );
    wrapper.unmount();
  });

  it('guarda o link gerado para a próxima abertura', async () => {
    const wrapper = mountDialog();
    await flushPromises();
    expect(wrapper.find('#tv-display-url').exists()).toBe(false);

    await wrapper.get('button.btn.outline').trigger('click');
    await flushPromises();

    expect((wrapper.get('#tv-display-url').element as HTMLInputElement).value).toBe(
      'https://app/display/table-1#token=abc',
    );
    expect(sessionStorage.getItem('tod:displayUrl:table-1')).toBe(
      'https://app/display/table-1#token=abc',
    );
    wrapper.unmount();
  });
});
