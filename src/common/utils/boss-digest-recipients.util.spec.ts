import { findBossDigestRecipientIds } from './boss-digest-recipients.util';

describe('findBossDigestRecipientIds', () => {
  it('lọc đúng: đang hoạt động, chưa xoá, vai BOSS, không có mfgRole', async () => {
    const findMany = jest.fn().mockResolvedValue([{ id: 'a' }, { id: 'b' }]);
    const ids = await findBossDigestRecipientIds({ user: { findMany } } as never);
    expect(ids).toEqual(['a', 'b']);
    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          isActive: true,
          deletedAt: null,
          mfgRole: null,
          roles: { some: { role: { name: 'BOSS' } } },
        },
      }),
    );
  });

  it('không có ai thì trả mảng rỗng', async () => {
    const findMany = jest.fn().mockResolvedValue([]);
    expect(await findBossDigestRecipientIds({ user: { findMany } } as never)).toEqual([]);
  });
});
