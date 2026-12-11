import { PrismaTx } from '../../prisma/prisma.service';
import { enqueueBossDigestItem } from './boss-digest-queue.util';

describe('enqueueBossDigestItem', () => {
  const run = async (input: Parameters<typeof enqueueBossDigestItem>[1]) => {
    const executeRaw = jest.fn().mockResolvedValue(1);
    await enqueueBossDigestItem({ $executeRaw: executeRaw } as unknown as PrismaTx, input);
    const call = executeRaw.mock.calls[0] as [TemplateStringsArray, ...unknown[]];
    return { sql: call[0].join('?'), values: call.slice(1) };
  };

  it('upsert theo (type, dedupeKey) với mục chưa gom: tăng count, giữ firstAt, cập nhật nội dung mới nhất', async () => {
    const { sql } = await run({
      type: 'PURCHASE_DEMAND_DROPPED',
      dedupeKey: 'PURCHASE_DEMAND_DROPPED:7:9',
      title: 't',
      message: 'm',
    });
    expect(sql).toContain('ON CONFLICT ("type", "dedupeKey") WHERE "digestKey" IS NULL');
    expect(sql).toContain('"count" = "boss_digest_items"."count" + 1');
    expect(sql).toContain('"lastAt" = EXCLUDED."lastAt"');
    expect(sql).not.toContain('"firstAt" = EXCLUDED');
  });

  it('truyền đủ giá trị, data thành JSON, thiếu thì null', async () => {
    const at = new Date('2026-12-10T01:00:00Z');
    const { values } = await run({
      type: 'PI_WORKSHOP_CHANGED',
      dedupeKey: 'k',
      entityType: 'PRODUCTION_INVOICE',
      entityId: '7',
      title: 't',
      message: 'm',
      data: { piCode: 'PI-7' },
      actorId: 'u1',
      at,
    });
    expect(values).toEqual([
      'PI_WORKSHOP_CHANGED',
      'k',
      'PRODUCTION_INVOICE',
      '7',
      't',
      'm',
      '{"piCode":"PI-7"}',
      'u1',
      at,
      at,
    ]);

    const { values: v2 } = await run({ type: 'X', dedupeKey: 'k2', title: 't', message: 'm' });
    expect(v2.slice(2, 4)).toEqual([null, null]);
    expect(v2[6]).toBeNull();
    expect(v2[7]).toBeNull();
  });

  it('lỗi ghi được ném ra cho nơi gọi', async () => {
    const client = {
      $executeRaw: jest.fn().mockRejectedValue(new Error('hỏng')),
    } as unknown as PrismaTx;
    await expect(
      enqueueBossDigestItem(client, { type: 'X', dedupeKey: 'k', title: 't', message: 'm' }),
    ).rejects.toThrow('hỏng');
  });
});
