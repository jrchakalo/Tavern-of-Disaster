import { describe, it, expect, beforeEach, vi } from 'vitest';
import { flushPromises, mount, shallowMount } from '@vue/test-utils';
import { ref } from 'vue';

vi.mock('pinia', async () => {
  const actual = await vi.importActual<typeof import('pinia')>('pinia');
  const hasRefs = (store: unknown): store is { __refs: Record<string, unknown> } =>
    Boolean(store && typeof store === 'object' && '__refs' in (store as Record<string, unknown>));
  return {
    ...actual,
    storeToRefs: (store: unknown) =>
      hasRefs(store) ? store.__refs : actual.storeToRefs(store as never),
  };
});

const routerMock = vi.hoisted(() => ({ replace: vi.fn(), push: vi.fn() }));
vi.mock('vue-router', () => ({
  useRouter: () => routerMock,
  onBeforeRouteLeave: vi.fn(),
}));

const userStoreStub = {
  __refs: {
    profile: ref<unknown>(null),
    isLoading: ref(false),
  },
  fetchProfile: vi.fn(() => Promise.resolve(null)),
  updateProfile: vi.fn(),
  clear: vi.fn(),
};
vi.mock('../../stores/userStore', () => ({ useUserStore: () => userStoreStub }));

const systemStoreStub = {
  __refs: {
    systems: ref<unknown[]>([]),
    isLoading: ref(false),
    isLoaded: ref(true),
  },
  fetchAll: vi.fn(() => Promise.resolve()),
};
vi.mock('../../stores/systemStore', () => ({ useSystemStore: () => systemStoreStub }));

const toastMock = vi.hoisted(() => ({
  success: vi.fn(),
  error: vi.fn(),
  info: vi.fn(),
  warning: vi.fn(),
}));
vi.mock('../../services/toast', () => ({ toast: toastMock }));

vi.mock('../../services/authService', () => ({ clearAuthToken: vi.fn() }));
vi.mock('../../services/storageService', () => ({ uploadAvatar: vi.fn() }));

const userServiceMock = vi.hoisted(() => ({
  changePassword: vi.fn(),
  deleteAccount: vi.fn(),
}));
vi.mock('../../services/userService', () => userServiceMock);

import { clearAuthToken } from '../../services/authService';
import ProfileView from '../ProfileView.vue';

const profileFixture = {
  _id: 'u-1',
  username: 'ana',
  email: 'ana@example.com',
  displayName: 'Ana, a Ladina',
  avatarUrl: null,
  bio: null,
  preferredSystemId: null,
  measurementColor: null,
};

function mountProfile() {
  return shallowMount(ProfileView, {
    global: { stubs: { teleport: true, Transition: false } },
  });
}

describe('ProfileView loading and save bar', () => {
  beforeEach(() => {
    userStoreStub.__refs.profile.value = null;
    userStoreStub.__refs.isLoading.value = true;
    userStoreStub.fetchProfile.mockClear();
    userStoreStub.clear.mockClear();
    routerMock.push.mockClear();
    toastMock.success.mockClear();
    toastMock.error.mockClear();
    userServiceMock.changePassword.mockReset();
    userServiceMock.deleteAccount.mockReset();
    vi.mocked(clearAuthToken).mockClear();
  });

  it('shows a skeleton instead of the empty form while the profile is loading', async () => {
    const wrapper = mountProfile();
    await flushPromises();

    expect(wrapper.find('.profile-skeleton').exists()).toBe(true);
    expect(wrapper.find('.profile-skeleton').attributes('aria-busy')).toBe('true');
    expect(wrapper.text()).toContain('Carregando perfil');
    expect(wrapper.text()).not.toContain('Não informado pela API');
    // O "?" do avatar vazio não pode piscar antes do perfil.
    expect(wrapper.find('.avatar-preview').exists()).toBe(false);
    expect(wrapper.text()).not.toContain('?');
    expect(wrapper.find('.save-bar').exists()).toBe(false);

    wrapper.unmount();
  });

  it('renders the form and keeps save/discard disabled with a clean profile', async () => {
    userStoreStub.__refs.profile.value = profileFixture;
    userStoreStub.__refs.isLoading.value = false;

    const wrapper = mountProfile();
    await flushPromises();

    expect(wrapper.find('.profile-skeleton').exists()).toBe(false);
    expect(wrapper.find('.avatar-preview').exists()).toBe(true);
    expect(wrapper.find('#profile-display-name').exists()).toBe(true);
    expect(wrapper.text()).toContain('ana@example.com');

    const saveBar = wrapper.find('.save-bar');
    expect(saveBar.exists()).toBe(true);
    expect(saveBar.text()).toContain('Tudo salvo');
    const buttons = saveBar.findAll('button');
    expect(buttons).toHaveLength(2);
    expect(buttons.every((button) => button.attributes('disabled') !== undefined)).toBe(true);

    wrapper.unmount();
  });
});

function mountFullProfile() {
  userStoreStub.__refs.profile.value = profileFixture;
  userStoreStub.__refs.isLoading.value = false;
  return mount(ProfileView, {
    global: { stubs: { teleport: true } },
  });
}

async function clickButton(
  wrapper: ReturnType<typeof mountFullProfile>,
  label: string,
  type?: string,
) {
  const button = wrapper
    .findAll('button')
    .find(
      (candidate) =>
        candidate.text().includes(label) &&
        (type === undefined || candidate.attributes('type') === type),
    );
  expect(button, `botão "${label}"`).toBeTruthy();
  await button!.trigger('click');
  await flushPromises();
}

async function submitForm(
  wrapper: ReturnType<typeof mountFullProfile>,
  id: string,
) {
  await wrapper.find(`#${id}`).trigger('submit');
  await flushPromises();
}

describe('ProfileView account security dialogs', () => {
  beforeEach(() => {
    userStoreStub.__refs.profile.value = profileFixture;
    userStoreStub.__refs.isLoading.value = false;
    userStoreStub.fetchProfile.mockClear();
    userStoreStub.clear.mockClear();
    routerMock.push.mockClear();
    toastMock.success.mockClear();
    userServiceMock.changePassword.mockReset();
    userServiceMock.deleteAccount.mockReset();
    vi.mocked(clearAuthToken).mockClear();
  });

  it('valida senha atual, tamanho e confirmação antes de chamar a API', async () => {
    const wrapper = mountFullProfile();
    await flushPromises();

    await clickButton(wrapper, 'Alterar senha');

    await submitForm(wrapper, 'change-password-form');
    expect(wrapper.text()).toContain('Informe a senha atual.');
    expect(wrapper.text()).toContain('Informe a nova senha.');
    expect(userServiceMock.changePassword).not.toHaveBeenCalled();

    await wrapper.find('#profile-password-current').setValue('atual-123');
    await wrapper.find('#profile-password-new').setValue('curta');
    await wrapper.find('#profile-password-confirm').setValue('curta');
    await submitForm(wrapper, 'change-password-form');
    expect(wrapper.text()).toContain('pelo menos 8 caracteres');
    expect(userServiceMock.changePassword).not.toHaveBeenCalled();

    await wrapper.find('#profile-password-new').setValue('nova-senha-1');
    await wrapper.find('#profile-password-confirm').setValue('outra-senha-2');
    await submitForm(wrapper, 'change-password-form');
    expect(wrapper.text()).toContain('As senhas não são iguais.');
    expect(userServiceMock.changePassword).not.toHaveBeenCalled();

    wrapper.unmount();
  });

  it('troca a senha, limpa a sessão e volta ao login com aviso', async () => {
    userServiceMock.changePassword.mockResolvedValue({ message: 'Senha alterada.' });
    const wrapper = mountFullProfile();
    await flushPromises();

    await clickButton(wrapper, 'Alterar senha');
    await wrapper.find('#profile-password-current').setValue('atual-123');
    await wrapper.find('#profile-password-new').setValue('nova-senha-1');
    await wrapper.find('#profile-password-confirm').setValue('nova-senha-1');
    await submitForm(wrapper, 'change-password-form');

    expect(userServiceMock.changePassword).toHaveBeenCalledWith('atual-123', 'nova-senha-1');
    expect(clearAuthToken).toHaveBeenCalled();
    expect(userStoreStub.clear).toHaveBeenCalled();
    expect(toastMock.success).toHaveBeenCalledWith('Senha alterada. Entre de novo.');
    expect(routerMock.push).toHaveBeenCalledWith({
      name: 'login',
      query: { message: 'Senha alterada. Entre de novo.' },
    });

    wrapper.unmount();
  });

  it('exige o nome de usuário exato antes de excluir a conta', async () => {
    const wrapper = mountFullProfile();
    await flushPromises();

    await clickButton(wrapper, 'Excluir conta');

    await wrapper.find('#profile-delete-username').setValue('outra-pessoa');
    await wrapper.find('#profile-delete-password').setValue('atual-123');
    await submitForm(wrapper, 'delete-account-form');
    expect(wrapper.text()).toContain('O nome digitado não confere com o seu login.');
    expect(userServiceMock.deleteAccount).not.toHaveBeenCalled();

    wrapper.unmount();
  });

  it('exclui a conta, limpa a sessão e volta para a landing', async () => {
    userServiceMock.deleteAccount.mockResolvedValue({ message: 'Conta excluída.' });
    const wrapper = mountFullProfile();
    await flushPromises();

    await clickButton(wrapper, 'Excluir conta');
    await wrapper.find('#profile-delete-username').setValue('ana');
    await wrapper.find('#profile-delete-password').setValue('atual-123');
    await submitForm(wrapper, 'delete-account-form');

    expect(userServiceMock.deleteAccount).toHaveBeenCalledWith('atual-123', 'ana');
    expect(clearAuthToken).toHaveBeenCalled();
    expect(userStoreStub.clear).toHaveBeenCalled();
    expect(toastMock.success).toHaveBeenCalledWith('Conta excluída.');
    expect(routerMock.push).toHaveBeenCalledWith({ name: 'home' });

    wrapper.unmount();
  });
});
