// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render } from 'lithent/test';
import { fireEvent, screen } from '@testing-library/dom';
import type { AlbumSummary, ImageItem, TagSummary } from '@/shared/types';
import { ImageManageTable } from '../components/admin/ImageManageTable';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const ALBUMS: AlbumSummary[] = [
  { id: 'alb-1', name: '제주 여행', description: '', imageCount: 2, createdAt: 1, updatedAt: 1 },
];
const TAGS: TagSummary[] = [{ id: 1, name: '바다', imageCount: 1 }];

const SAMPLE_ITEMS: ImageItem[] = [
  {
    id: 'img-11111111',
    mediaType: 'image',
    durationMs: 0,
    albumId: 'alb-1',
    albumName: '제주 여행',
    caption: '협재 해변',
    tags: ['바다'],
    takenAt: new Date(2026, 4, 10, 12, 30).getTime(),
    hasExifDate: true,
    uploadedAt: new Date(2026, 4, 10, 13, 0).getTime(),
    width: 2048,
    height: 1536,
    thumbUrl: '/api/media/thumb/img-11111111',
    displayUrl: '/api/media/display/img-11111111',
  },
  {
    id: 'img-22222222',
    mediaType: 'image',
    durationMs: 0,
    albumId: null,
    albumName: null,
    caption: '서울 카페',
    tags: ['일상'],
    takenAt: new Date(2026, 4, 9, 10, 0).getTime(),
    hasExifDate: false,
    uploadedAt: new Date(2026, 4, 9, 10, 0).getTime(),
    width: 1600,
    height: 1200,
    thumbUrl: '/api/media/thumb/img-22222222',
    displayUrl: '/api/media/display/img-22222222',
  },
];

async function flush() {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
}

describe('ImageManageTable component', () => {
  it('supports inline metadata editing and single delete with confirmation modal', async () => {
    let store = [...SAMPLE_ITEMS];
    const onDataChanged = vi.fn();

    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      const method = init?.method ?? 'GET';

      if (url.startsWith('/api/images') && method === 'GET') {
        return new Response(
          JSON.stringify({ total: store.length, offset: 0, limit: 40, items: store }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }

      if (url === '/api/admin/images/img-11111111' && method === 'PATCH') {
        const body = JSON.parse(String(init?.body)) as { caption: string; tags: string[] };
        store = store.map((item) =>
          item.id === 'img-11111111' ? { ...item, caption: body.caption, tags: body.tags } : item
        );
        return new Response(JSON.stringify(store[0]), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }

      if (url === '/api/admin/images/img-22222222' && method === 'DELETE') {
        store = store.filter((item) => item.id !== 'img-22222222');
        return new Response(JSON.stringify({ ok: true, deletedId: 'img-22222222' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }

      return new Response('not found', { status: 404 });
    });

    render(<ImageManageTable albums={ALBUMS} tags={TAGS} onDataChanged={onDataChanged} />);
    await flush();

    expect(screen.getByTestId('image-row-img-11111111')).toBeTruthy();
    expect(screen.getByTestId('image-row-img-22222222')).toBeTruthy();

    // Inline edit row 1
    await act(() => {
      fireEvent.click(screen.getByTestId('edit-image-img-11111111'));
    });
    await act(() => {
      fireEvent.input(screen.getByTestId('edit-caption-img-11111111'), {
        target: { value: '수정된 협재 해변' },
      });
      fireEvent.input(screen.getByTestId('edit-tags-img-11111111'), {
        target: { value: '바다, 석양' },
      });
    });
    await act(async () => {
      fireEvent.click(screen.getByTestId('save-edit-img-11111111'));
      await new Promise((r) => setTimeout(r, 0));
    });

    expect(screen.getByTestId('image-row-img-11111111').textContent).toContain('수정된 협재 해변');
    expect(screen.getByTestId('image-row-img-11111111').textContent).toContain('#석양');
    expect(onDataChanged).toHaveBeenCalledTimes(1);

    // Single delete opens confirmation modal before calling DELETE
    await act(() => {
      fireEvent.click(screen.getByTestId('delete-image-img-22222222'));
    });
    expect(screen.getByTestId('confirm-modal')).toBeTruthy();
    expect(fetchMock).not.toHaveBeenCalledWith('/api/admin/images/img-22222222', expect.anything());

    await act(async () => {
      fireEvent.click(screen.getByTestId('confirm-modal-confirm'));
      await new Promise((r) => setTimeout(r, 0));
    });

    expect(screen.queryByTestId('image-row-img-22222222')).toBeNull();
    expect(onDataChanged).toHaveBeenCalledTimes(2);
  });

  it('supports multi-select bulk delete via confirmation modal', async () => {
    let store = [...SAMPLE_ITEMS];
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      const method = init?.method ?? 'GET';

      if (url.startsWith('/api/images') && method === 'GET') {
        return new Response(
          JSON.stringify({ total: store.length, offset: 0, limit: 40, items: store }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }

      if (url === '/api/admin/images/bulk-delete' && method === 'POST') {
        const body = JSON.parse(String(init?.body)) as { ids: string[] };
        store = store.filter((item) => !body.ids.includes(item.id));
        return new Response(JSON.stringify({ ok: true, deletedIds: body.ids }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }

      return new Response('not found', { status: 404 });
    });

    render(<ImageManageTable albums={ALBUMS} tags={TAGS} />);
    await flush();

    await act(() => {
      fireEvent.click(screen.getByTestId('manage-select-all'));
    });
    await act(() => {
      fireEvent.click(screen.getByTestId('bulk-delete-button'));
    });
    expect(screen.getByTestId('confirm-modal')).toBeTruthy();

    await act(async () => {
      fireEvent.click(screen.getByTestId('confirm-modal-confirm'));
      await new Promise((r) => setTimeout(r, 0));
    });

    expect(fetchMock).toHaveBeenCalledWith(
      '/api/admin/images/bulk-delete',
      expect.objectContaining({ method: 'POST' })
    );
    expect(screen.queryByTestId('image-row-img-11111111')).toBeNull();
    expect(screen.queryByTestId('image-row-img-22222222')).toBeNull();
  });

  it('supports bulk album move and bulk tag add/remove via bulk-action bar', async () => {
    let store = SAMPLE_ITEMS.map((item) => ({ ...item, tags: [...item.tags] }));
    const onDataChanged = vi.fn();

    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      const method = init?.method ?? 'GET';

      if (url.startsWith('/api/images') && method === 'GET') {
        return new Response(
          JSON.stringify({ total: store.length, offset: 0, limit: 40, items: store }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }

      if (url === '/api/admin/images/bulk-update' && method === 'POST') {
        const body = JSON.parse(String(init?.body)) as {
          ids: string[];
          albumId?: string | null;
          addTags?: string[];
          removeTags?: string[];
        };
        const idSet = new Set(body.ids);
        store = store.map((item) => {
          if (!idSet.has(item.id)) return item;
          let nextAlbumId = item.albumId;
          let nextAlbumName = item.albumName;
          if ('albumId' in body) {
            nextAlbumId = body.albumId ?? null;
            nextAlbumName =
              body.albumId === 'alb-1'
                ? '제주 여행'
                : body.albumId === null
                  ? null
                  : item.albumName;
          }
          const tagSet = new Set(item.tags);
          for (const t of body.removeTags ?? []) tagSet.delete(t);
          for (const t of body.addTags ?? []) tagSet.add(t);
          return {
            ...item,
            albumId: nextAlbumId,
            albumName: nextAlbumName,
            tags: Array.from(tagSet).sort(),
          };
        });
        return new Response(
          JSON.stringify({ ok: true, updatedIds: body.ids, updatedCount: body.ids.length }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }

      return new Response('not found', { status: 404 });
    });

    render(<ImageManageTable albums={ALBUMS} tags={TAGS} onDataChanged={onDataChanged} />);
    await flush();

    // Select both images -> bulk-action-bar appears
    await act(() => {
      fireEvent.click(screen.getByTestId('manage-select-all'));
    });
    expect(screen.getByTestId('bulk-action-bar')).toBeTruthy();

    // 1. Move both to '제주 여행'
    await act(() => {
      fireEvent.change(screen.getByTestId('bulk-album-select'), { target: { value: 'alb-1' } });
    });
    await act(async () => {
      fireEvent.click(screen.getByTestId('bulk-move-album-button'));
      await new Promise((r) => setTimeout(r, 0));
    });

    expect(screen.getByTestId('image-row-img-22222222').textContent).toContain('제주 여행');
    expect(screen.getByTestId('manage-success').textContent).toContain('제주 여행');

    // 2. Add tags '가족, 추억' to selected images
    await act(() => {
      fireEvent.input(screen.getByTestId('bulk-tags-input'), { target: { value: '가족, 추억' } });
    });
    await act(async () => {
      fireEvent.click(screen.getByTestId('bulk-add-tags-button'));
      await new Promise((r) => setTimeout(r, 0));
    });

    expect(screen.getByTestId('image-row-img-11111111').textContent).toContain('#가족');
    expect(screen.getByTestId('image-row-img-22222222').textContent).toContain('#추억');

    // 3. Quick-remove tag '#바다' via selected tag pill
    await act(async () => {
      fireEvent.click(screen.getByTestId('bulk-quick-remove-tag-바다'));
      await new Promise((r) => setTimeout(r, 0));
    });

    expect(screen.getByTestId('image-row-img-11111111').textContent).not.toContain('#바다');
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/admin/images/bulk-update',
      expect.objectContaining({ method: 'POST' })
    );
    expect(onDataChanged).toHaveBeenCalledTimes(3);
  });

  it('allows admin to change page size (40 -> 100 -> 500) and reloads from offset 0', async () => {
    const requestedUrls: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      requestedUrls.push(url);
      return new Response(
        JSON.stringify({ total: SAMPLE_ITEMS.length, offset: 0, limit: 100, items: SAMPLE_ITEMS }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    });

    render(<ImageManageTable albums={ALBUMS} tags={TAGS} />);
    await flush();
    expect(requestedUrls[0]).toContain('offset=0&limit=40');

    await act(async () => {
      fireEvent.change(screen.getByTestId('manage-page-size'), { target: { value: '200' } });
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(requestedUrls[1]).toContain('offset=0&limit=200');

    await act(async () => {
      fireEvent.change(screen.getByTestId('manage-page-size'), { target: { value: '500' } });
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(requestedUrls[2]).toContain('offset=0&limit=500');
  });

  it('filters by missing shooting date (hasExifDate=false) and bulk-assigns takenAt', async () => {
    const requestedUrls: string[] = [];
    let lastBulkPayload: Record<string, unknown> | null = null;

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      const method = init?.method ?? 'GET';

      if (url.startsWith('/api/images') && method === 'GET') {
        requestedUrls.push(url);
        const items = url.includes('hasExifDate=false') ? [SAMPLE_ITEMS[1]] : SAMPLE_ITEMS;
        return new Response(JSON.stringify({ total: items.length, offset: 0, limit: 40, items }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }

      if (url === '/api/admin/images/bulk-update' && method === 'POST') {
        lastBulkPayload = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return new Response(
          JSON.stringify({ ok: true, updatedIds: ['img-22222222'], updatedCount: 1 }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }

      return new Response('not found', { status: 404 });
    });

    render(<ImageManageTable albums={ALBUMS} tags={TAGS} />);
    await flush();

    // Filter to missing shooting date only
    await act(async () => {
      fireEvent.change(screen.getByTestId('manage-exif-filter'), { target: { value: 'false' } });
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(requestedUrls[1]).toContain('hasExifDate=false');
    expect(screen.queryByTestId('image-row-img-11111111')).toBeNull();
    expect(screen.getByTestId('image-row-img-22222222')).toBeTruthy();

    // Select the missing-EXIF photo and bulk-assign a shooting date
    await act(() => {
      fireEvent.click(screen.getByTestId('select-image-img-22222222'));
    });
    await act(() => {
      fireEvent.input(screen.getByTestId('bulk-taken-at-input'), {
        target: { value: '2025-08-15T14:30' },
      });
    });
    await act(async () => {
      fireEvent.click(screen.getByTestId('bulk-set-taken-at-button'));
      await new Promise((r) => setTimeout(r, 0));
    });

    expect(lastBulkPayload).toEqual({
      ids: ['img-22222222'],
      takenAt: new Date('2025-08-15T14:30').getTime(),
    });
    expect(screen.getByTestId('manage-success').textContent).toContain('촬영일을');
  });

  it('sorts by size_desc and displays item file sizes in the table', async () => {
    const requestedUrls: string[] = [];
    const sizedItems: ImageItem[] = [
      { ...SAMPLE_ITEMS[0], sizeBytes: 350_000 },
      {
        ...SAMPLE_ITEMS[1],
        mediaType: 'video',
        durationMs: 65_000,
        sizeBytes: 15_728_640, // 15 MB
      },
    ];

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      requestedUrls.push(url);
      if (url.startsWith('/api/images')) {
        const sorted = url.includes('sort=size_desc')
          ? sizedItems.slice().sort((a, b) => (b.sizeBytes ?? 0) - (a.sizeBytes ?? 0))
          : sizedItems;
        return new Response(
          JSON.stringify({ total: sorted.length, offset: 0, limit: 40, items: sorted }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response('not found', { status: 404 });
    });

    render(<ImageManageTable albums={ALBUMS} tags={TAGS} />);
    await flush();

    expect(screen.getByTestId('manage-item-size-img-22222222').textContent).toBe('15.0 MB');

    await act(async () => {
      fireEvent.change(screen.getByTestId('manage-sort-select'), {
        target: { value: 'size_desc' },
      });
      await new Promise((r) => setTimeout(r, 0));
    });

    expect(requestedUrls.some((u) => u.includes('sort=size_desc'))).toBe(true);
  });
});
