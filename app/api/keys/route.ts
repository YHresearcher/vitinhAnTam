import { NextRequest, NextResponse } from 'next/server';
import { getServerSupabase } from '@/lib/server/supabaseAdmin';
import { requireStaff, getSession } from '@/lib/server/auth';

// Chỉ chấp nhận session cookie đã ký. KHÔNG tin x-staff-role/Referer:
// cả hai đều giả được bằng curl và từng khiến toàn bộ kho key bị lộ.
function isStaff(request: NextRequest): boolean {
  return requireStaff(request) !== null;
}

/** Chỉ admin mới được nhập/sửa/xóa kho key, sửa giá và duyệt cấp key. */
function isAdmin(request: NextRequest): boolean {
  return getSession(request)?.role === 'admin';
}

/** Nhân viên hiện trường (NVKD / thuê ngoài): được xin key, không được thấy mã key. */
function isFieldStaffRole(role: string): boolean {
  return role === 'salesman' || role === 'outsourced';
}

/**
 * Hàng key đã lược bỏ cho nhân viên hiện trường: chỉ đủ để đếm số lượng
 * còn lại theo phân loại. TUYỆT ĐỐI không trả key_code, giá nhập/giá bán
 * hay thông tin khách của key đã cấp.
 */
function redactKeyRow(row: Record<string, unknown>): Record<string, unknown> {
  return {
    id: row.id,
    category_id: row.category_id,
    category_name: row.category_name,
    status: row.status,
    created_at: row.created_at,
  };
}

/** Được thấy giá nhập (giá vốn) của key: admin, founder, quản lý bán hàng. */
function canSeeKeyImportPrice(role: string): boolean {
  return role === 'admin' || role === 'co_founder' || role === 'sales_manager';
}

function stripKeyImportPrice(rows: Record<string, unknown>[]): Record<string, unknown>[] {
  return rows.map((k) => {
    const { import_price: _importPrice, ...rest } = k;
    return rest;
  });
}

function stripCategoryImportPrice(rows: Record<string, unknown>[]): Record<string, unknown>[] {
  return rows.map((c) => {
    const { default_import_price: _defaultImportPrice, ...rest } = c;
    return rest;
  });
}

// GET /api/keys — Tải toàn bộ danh mục key, kho key, và yêu cầu cấp key từ Supabase.
// Phân quyền xem giá (chốt 2026-12-18): admin + đồng sáng lập (founder) +
// quản lý bán hàng thấy cả giá nhập lẫn giá bán; nhân viên còn lại (kỹ thuật,
// quản lý kỹ thuật) chỉ thấy giá bán — import_price và default_import_price
// bị lược khỏi dữ liệu trả về, không chỉ ẩn trên giao diện.
// Nhân viên hiện trường (NVKD/thuê ngoài) cũng được tải danh mục để tạo yêu
// cầu cấp key, nhưng chỉ nhận key đã lược bỏ (không mã key/giá) và chỉ yêu
// cầu của chính mình — sửa lỗi 2026-10-28: cổng này chặn NVKD nên ô chọn
// phân loại trống.
export async function GET(request: NextRequest) {
  const session = getSession(request);
  if (!session) {
    return NextResponse.json({ error: 'Forbidden', message: 'Không có quyền truy cập kho key.' }, { status: 403 });
  }

  const db = getServerSupabase();
  if (!db) {
    return NextResponse.json({ success: false, message: 'Chưa cấu hình Supabase Server Key' }, { status: 500 });
  }

  try {
    const [catsRes, keysRes, reqsRes] = await Promise.all([
      db.from('key_categories').select('*').order('created_at', { ascending: true }),
      db.from('license_keys').select('*').order('created_at', { ascending: false }),
      db.from('key_release_requests').select('*').order('created_at', { ascending: false }),
    ]);

    if (isFieldStaffRole(session.role)) {
      const ownRequests = (reqsRes.data || []).filter(
        (r: Record<string, unknown>) => r.requester_id === session.sub
      );
      return NextResponse.json({
        success: true,
        categories: stripCategoryImportPrice(catsRes.data || []),
        keys: (keysRes.data || []).map((k: Record<string, unknown>) => redactKeyRow(k)),
        requests: ownRequests,
      });
    }

    // Admin + founder + quản lý bán hàng: thấy cả giá nhập và giá bán.
    if (canSeeKeyImportPrice(session.role)) {
      return NextResponse.json({
        success: true,
        categories: catsRes.data || [],
        keys: keysRes.data || [],
        requests: reqsRes.data || [],
      });
    }

    // Nhân viên còn lại (kỹ thuật, quản lý kỹ thuật): chỉ thấy giá bán.
    return NextResponse.json({
      success: true,
      categories: stripCategoryImportPrice(catsRes.data || []),
      keys: stripKeyImportPrice(keysRes.data || []),
      requests: reqsRes.data || [],
    });
  } catch (error: unknown) {
    const msg = error instanceof Error ? error.message : 'Lỗi tải dữ liệu key';
    return NextResponse.json({ success: false, message: msg }, { status: 500 });
  }
}

// POST /api/keys — Thêm key đơn lẻ, thêm batch, thêm category, tạo yêu cầu cấp key.
// Hành động create_request mở cho mọi nhân viên đã đăng nhập (kể cả NVKD/thuê
// ngoài); nhập key và tạo/sửa phân loại chỉ dành cho admin (khóa 2026-12-18:
// trước đây mọi STAFF_ROLES gọi thẳng API đều nhập/sửa được kho và giá).
// Người yêu cầu luôn lấy từ session đã ký, không tin trường requester_* do
// client gửi.
export async function POST(request: NextRequest) {
  const session = getSession(request);
  if (!session) {
    return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
  }

  const db = getServerSupabase();
  if (!db) {
    return NextResponse.json({ success: false, message: 'Chưa cấu hình Supabase' }, { status: 500 });
  }

  try {
    const body = await request.json();
    const action = body.action;

    if (action === 'create_request' && body.request) {
      const req = {
        ...body.request,
        requester_id: session.sub,
        requester_name: session.name,
        requester_role: session.role,
      };
      const { data, error } = await db.from('key_release_requests').upsert([req]).select('*').single();
      if (error) throw error;
      return NextResponse.json({ success: true, request: data });
    }

    if (!isAdmin(request)) {
      return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
    }

    if (action === 'add_key' && body.key) {
      const { data, error } = await db.from('license_keys').insert([body.key]).select('*').single();
      if (error) throw error;
      return NextResponse.json({ success: true, key: data });
    }

    if (action === 'add_batch' && Array.isArray(body.keys)) {
      const { data, error } = await db.from('license_keys').insert(body.keys).select('*');
      if (error) throw error;
      return NextResponse.json({ success: true, keys: data, count: data?.length || 0 });
    }

    if (action === 'add_category' && body.category) {
      const { data, error } = await db.from('key_categories').upsert([body.category]).select('*').single();
      if (error) throw error;
      return NextResponse.json({ success: true, category: data });
    }

    return NextResponse.json({ success: false, message: 'Hành động không hợp lệ' }, { status: 400 });
  } catch (error: unknown) {
    const msg = error instanceof Error ? error.message : 'Lỗi xử lý key';
    return NextResponse.json({ success: false, message: msg }, { status: 500 });
  }
}

// PATCH /api/keys — Cập nhật key hoặc yêu cầu cấp key.
// Phân quyền ghi (khóa 2026-12-18): sửa giá (đơn lẻ/hàng loạt), gán key,
// duyệt/từ chối yêu cầu, khôi phục key lỗi — chỉ admin, khớp nút bấm trên
// giao diện. Nhân viên/founder chỉ được báo kết quả kích hoạt (key hoạt
// động / key lỗi) cho phiếu cấp key; ngoài STAFF_ROLES thì chỉ phiếu của
// chính mình. Trước đây mọi STAFF_ROLES gọi thẳng API đều sửa được giá,
// gán key và tự duyệt yêu cầu của mình.
export async function PATCH(request: NextRequest) {
  const session = getSession(request);
  if (!session) {
    return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
  }
  const admin = session.role === 'admin';

  const db = getServerSupabase();
  if (!db) {
    return NextResponse.json({ success: false, message: 'Chưa cấu hình Supabase' }, { status: 500 });
  }

  try {
    const body = await request.json();
    const { action, id, data } = body;

    // Cập nhật giá hàng loạt cho mọi key đang SẴN SÀNG của một phân loại
    if (action === 'bulk_update_prices') {
      if (!admin) {
        return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
      }
      const categoryId = typeof body.category_id === 'string' ? body.category_id : '';
      const importPrice = Number(body.import_price);
      const unitPrice = Number(body.unit_price);
      if (!categoryId || !Number.isFinite(importPrice) || !Number.isFinite(unitPrice) || importPrice < 0 || unitPrice < 0) {
        return NextResponse.json({ success: false, message: 'Thiếu phân loại hoặc giá không hợp lệ' }, { status: 400 });
      }
      const { data: updated, error } = await db
        .from('license_keys')
        .update({ import_price: importPrice, unit_price: unitPrice })
        .eq('category_id', categoryId)
        .eq('status', 'available')
        .select('id');
      if (error) throw error;
      return NextResponse.json({ success: true, count: updated?.length || 0 });
    }

    // Hiệu chỉnh giá ĐỒNG LOẠT (công cụ riêng ở trang Quản lý key):
    // phạm vi = 1 phân loại hoặc tất cả; chỉ key đang SẴN SÀNG.
    // mode 'set': đặt giá cố định (trường null = giữ nguyên; 0 = hiển thị "Liên hệ").
    // mode 'percent': tăng/giảm theo % trên giá hiện tại (trường null = giữ
    // nguyên), kết quả làm tròn đến hàng nghìn đồng.
    if (action === 'bulk_adjust_prices') {
      if (!admin) {
        return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
      }
      const categoryId =
        typeof body.category_id === 'string' && body.category_id ? body.category_id : null;
      const mode = body.mode === 'percent' ? 'percent' : 'set';
      const rawImport = body.import_price;
      const rawUnit = body.unit_price;
      const importVal =
        rawImport === null || rawImport === undefined || rawImport === '' ? null : Number(rawImport);
      const unitVal =
        rawUnit === null || rawUnit === undefined || rawUnit === '' ? null : Number(rawUnit);
      if (importVal === null && unitVal === null) {
        return NextResponse.json(
          { success: false, message: 'Chưa nhập giá trị hiệu chỉnh nào' },
          { status: 400 }
        );
      }
      if (
        (importVal !== null && !Number.isFinite(importVal)) ||
        (unitVal !== null && !Number.isFinite(unitVal)) ||
        (mode === 'set' && ((importVal !== null && importVal < 0) || (unitVal !== null && unitVal < 0))) ||
        (mode === 'percent' && ((importVal !== null && importVal <= -100) || (unitVal !== null && unitVal <= -100)))
      ) {
        return NextResponse.json({ success: false, message: 'Giá trị hiệu chỉnh không hợp lệ' }, { status: 400 });
      }

      let query = db
        .from('license_keys')
        .select('id, import_price, unit_price')
        .eq('status', 'available');
      if (categoryId) query = query.eq('category_id', categoryId);
      const { data: keys, error: fetchError } = await query;
      if (fetchError) throw fetchError;
      if (!keys || keys.length === 0) {
        return NextResponse.json({ success: true, count: 0, updated: [] });
      }

      const roundThousand = (v: number) => Math.max(0, Math.round(v / 1000) * 1000);
      const updated: { id: string; import_price: number; unit_price: number }[] = [];
      for (const k of keys) {
        const oldImport = Number(k.import_price) || 0;
        const oldUnit = Number(k.unit_price) || 0;
        const newImport =
          importVal === null
            ? oldImport
            : mode === 'set'
              ? importVal
              : roundThousand(oldImport * (1 + importVal / 100));
        const newUnit =
          unitVal === null
            ? oldUnit
            : mode === 'set'
              ? unitVal
              : roundThousand(oldUnit * (1 + unitVal / 100));
        if (newImport === oldImport && newUnit === oldUnit) continue;
        const { error: updError } = await db
          .from('license_keys')
          .update({ import_price: newImport, unit_price: newUnit })
          .eq('id', k.id);
        if (updError) throw updError;
        updated.push({ id: k.id, import_price: newImport, unit_price: newUnit });
      }
      return NextResponse.json({ success: true, count: updated.length, updated });
    }

    if (!id || !data) {
      return NextResponse.json({ success: false, message: 'Thiếu id hoặc dữ liệu cập nhật' }, { status: 400 });
    }

    if (action === 'update_key') {
      if (!admin) {
        // Không phải admin: chỉ báo kết quả kích hoạt — đổi trạng thái key
        // sang used/faulty kèm ghi chú. Sửa giá/mã/khách gán key là của admin.
        const fields = Object.keys(data);
        const lifecycleOnly =
          fields.every((f) => f === 'status' || f === 'notes') &&
          (data.status === 'used' || data.status === 'faulty');
        if (!lifecycleOnly) {
          return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
        }
        if (!isStaff(request)) {
          // Founder/NVKD/thuê ngoài: chỉ key thuộc phiếu của chính mình.
          const { data: keyRow } = await db
            .from('license_keys')
            .select('request_id')
            .eq('id', id)
            .maybeSingle();
          if (!keyRow?.request_id) {
            return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
          }
          const { data: reqRow } = await db
            .from('key_release_requests')
            .select('requester_id')
            .eq('id', keyRow.request_id)
            .maybeSingle();
          if (!reqRow || reqRow.requester_id !== session.sub) {
            return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
          }
        }
      }
      const { error } = await db.from('license_keys').update(data).eq('id', id);
      if (error) throw error;
      return NextResponse.json({ success: true });
    }

    if (action === 'update_request') {
      if (!admin) {
        // Không phải admin: chỉ báo key hoạt động / key lỗi. Duyệt, từ chối
        // và gán key (released_key_id/code có giá trị) là của admin.
        const allowedFields = [
          'status',
          'email_sent',
          'email_sent_at',
          'faulty_reason',
          'faulty_history',
          'admin_note',
          'released_key_id',
          'released_key_code',
          'updated_at',
        ];
        const lifecycleOnly =
          Object.keys(data).every((f) => allowedFields.includes(f)) &&
          (data.status === 'active_confirmed' || data.status === 'auto_re_requested') &&
          (data.released_key_id ?? null) === null &&
          (data.released_key_code ?? null) === null;
        if (!lifecycleOnly) {
          return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
        }
        if (!isStaff(request)) {
          const { data: reqRow } = await db
            .from('key_release_requests')
            .select('requester_id')
            .eq('id', id)
            .maybeSingle();
          if (!reqRow || reqRow.requester_id !== session.sub) {
            return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
          }
        }
      }
      const { error } = await db.from('key_release_requests').update(data).eq('id', id);
      if (error) throw error;
      return NextResponse.json({ success: true });
    }

    return NextResponse.json({ success: false, message: 'Hành động không hợp lệ' }, { status: 400 });
  } catch (error: unknown) {
    const msg = error instanceof Error ? error.message : 'Lỗi cập nhật key';
    return NextResponse.json({ success: false, message: msg }, { status: 500 });
  }
}

// DELETE /api/keys — Xóa key hoặc phân loại (chỉ admin)
export async function DELETE(request: NextRequest) {
  if (!isAdmin(request)) {
    return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
  }

  const db = getServerSupabase();
  if (!db) {
    return NextResponse.json({ success: false, message: 'Chưa cấu hình Supabase' }, { status: 500 });
  }

  try {
    let action: string | null = null;
    let id: string | null = null;

    const { searchParams } = new URL(request.url);
    action = searchParams.get('action');
    id = searchParams.get('id');

    if (!id) {
      try {
        const body = await request.json();
        action = body.action || action;
        id = body.id || id;
      } catch {
        // Body might be empty
      }
    }

    if (!id) {
      return NextResponse.json({ success: false, message: 'Thiếu id cần xóa' }, { status: 400 });
    }

    if (action === 'delete_key') {
      const { error } = await db.from('license_keys').delete().eq('id', id);
      if (error) throw error;
      return NextResponse.json({ success: true });
    }

    if (action === 'delete_category') {
      const { error } = await db.from('key_categories').delete().eq('id', id);
      if (error) throw error;
      return NextResponse.json({ success: true });
    }

    return NextResponse.json({ success: false, message: 'Hành động không hợp lệ' }, { status: 400 });
  } catch (error: unknown) {
    const msg = error instanceof Error ? error.message : 'Lỗi xóa key';
    return NextResponse.json({ success: false, message: msg }, { status: 500 });
  }
}
