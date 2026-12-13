'use strict';
/* 设备管理器窗口。数据全部来自主进程（devices:*），这里只负责画界面和收表单。 */
const api = window.apkstart;
const $ = (id) => document.getElementById(id);

let data = null;       // devices:list 的结果
let selected = '';     // 右侧正在编辑的设备
let draft = null;      // 表单里的值
let dirty = false;
let busy = false;

// 与托盘菜单一致：中文 / 泰语 / 其它语言一律英文
const T = (zh, en, th) => {
  const lang = data && data.language;
  return lang === 'zh-CN' ? zh : (lang === 'th' ? th : en);
};

/** 所有文字都走 textContent：设备名是用户输入，绝不拼进 innerHTML */
function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
    else node[k] = v;
  }
  node.append(...children.filter(Boolean));
  return node;
}

function setStatus(message, isError = false) {
  $('status').textContent = message;
  $('status').classList.toggle('error', isError);
}

function errorText(r) {
  const known = {
    DEVICE_BUSY: T('另一项设备操作还没结束', 'Another device operation is still in progress', 'ยังมีงานของอุปกรณ์อื่นทำอยู่'),
    DEVICE_STILL_RUNNING: T('当前设备没能关机，操作已取消', 'The current device could not be shut down; nothing was changed', 'ปิดอุปกรณ์ปัจจุบันไม่สำเร็จ จึงยกเลิกการทำงาน'),
    NOT_ENOUGH_SPACE: T(`磁盘空间不足：需要 ${gb(r.needMB)}，剩余 ${gb(r.freeMB)}`,
      `Not enough disk space: ${gb(r.needMB)} needed, ${gb(r.freeMB)} free`,
      `พื้นที่ดิสก์ไม่พอ: ต้องการ ${gb(r.needMB)} เหลือ ${gb(r.freeMB)}`),
  };
  return known[r.error] || window.apkstartRuntimeText(r.error, data && data.language) || r.error || T('操作失败', 'Operation failed', 'ทำรายการไม่สำเร็จ');
}
const gb = (mb) => `${((Number(mb) || 0) / 1024).toFixed(1)} GB`;

/** 执行一个耗时操作：期间锁住按钮，结束后刷新 */
async function act(message, fn, done) {
  if (busy) return null;
  busy = true;
  render();
  setStatus(message);
  let r = null;
  try {
    r = await fn();
    if (r && r.cancelled) setStatus('');
    else if (r && r.ok === false) setStatus(errorText(r), true);
    else setStatus(done || T('完成', 'Done', 'เสร็จแล้ว'));
  } catch (e) {
    setStatus(e.message, true);
  }
  busy = false;
  await refresh();
  return r;
}

const device = (id) => data.devices.find((d) => d.id === id);

function toDraft(d) {
  const manual = d.engine.autoMemory === false;
  return {
    name: d.name,
    preset: d.preset,
    manufacturer: d.manufacturer,
    model: d.model,
    engine: {
      androidApi: String(d.engine.androidApi),
      cores: manual ? d.engine.cores : 0,
      memoryMB: manual ? d.engine.memoryMB : 0,
      dataPartitionGB: d.engine.dataPartitionGB,
      gpuMode: d.engine.gpuMode,
      renderSize: d.engine.renderSize,
      lcdDensity: d.engine.lcdDensity,
      fps: d.engine.fps,
    },
    display: { orientationMode: d.display.orientationMode },
  };
}

function select_(id) {
  selected = id;
  draft = toDraft(device(id));
  dirty = false;
  render();
}

async function choose(id) {
  if (id === selected) return;
  if (dirty) {
    const r = await api.confirm({
      message: T('放弃未保存的修改？', 'Discard unsaved changes?', 'ทิ้งการแก้ไขที่ยังไม่บันทึกหรือไม่?'),
    });
    if (r.response !== 1) return;
  }
  setStatus('');
  select_(id);
}

async function refresh() {
  const r = await api.devices.list();
  if (!r.ok) { setStatus(errorText(r), true); return; }
  data = r;
  document.documentElement.lang = r.language;
  if (!device(selected)) { selected = r.activeDevice; dirty = false; }
  // 设置页也会改当前设备，没有未保存的修改时跟着磁盘上的值走
  if (!dirty) draft = toDraft(device(selected));
  render();
}

// ---------------- 左侧列表 ----------------

function summary(d) {
  const e = d.engine;
  const manual = e.autoMemory === false;
  const auto = T('自动', 'auto', 'อัตโนมัติ');
  return [
    `Android ${e.androidApi === '36' ? '16' : '14'}`,
    `CPU ${(manual && e.cores) || auto}`,
    `RAM ${manual && e.memoryMB ? gb(e.memoryMB) : auto}`,
    e.renderSize === 'auto' ? `${T('分辨率', 'Resolution', 'ความละเอียด')} ${auto}` : e.renderSize.replace('x', '×'),
    `${e.fps} Hz`,
  ].join(' · ');
}

function card(d) {
  const active = d.id === data.activeDevice;
  const running = active && data.running;
  const button = (label, onclick, disabled = false, extra = '', title = '') => el('button', {
    type: 'button', className: `btn sm ${extra}`, textContent: label, onclick, disabled: busy || disabled, title,
  });
  return el('div', { className: `card ${d.id === selected ? 'selected' : ''}`, onclick: () => choose(d.id) },
    el('div', { className: 'dm-card-head' },
      el('button', { type: 'button', className: 'dm-card-name', textContent: d.name }),
      active && el('span', { className: 'dm-badge on', textContent: T('当前', 'Current', 'เครื่องปัจจุบัน') }),
      el('span', {
        className: `dm-badge ${running ? 'on' : ''}`,
        textContent: running ? T('运行中', 'Running', 'กำลังใช้งาน') : T('已停止', 'Stopped', 'หยุดทำงาน'),
      })),
    el('div', { className: 'dm-card-spec', textContent: summary(d) }),
    el('div', { className: 'dm-card-actions', onclick: (ev) => ev.stopPropagation() },
      button(active ? T('启动', 'Start', 'เริ่มทำงาน') : T('切换使用', 'Switch', 'สลับใช้งาน'),
        () => switchTo(d.id), running, 'primary'),
      button(T('复制', 'Clone', 'ทำสำเนา'), () => cloneDevice(d)),
      button(T('删除', 'Delete', 'ลบ'), () => removeDevice(d.id), active || d.id === 'default', 'ghost danger',
        d.id === 'default' ? T('默认设备不能删除', 'The default device cannot be deleted', 'ลบอุปกรณ์เริ่มต้นไม่ได้')
          : (active ? T('请先切换到别的设备', 'Switch to another device first', 'ต้องสลับไปใช้อุปกรณ์อื่นก่อน') : ''))));
}

const switchTo = (id) => act(
  T('正在启动设备，可能需要几分钟…', 'Starting the device, this can take a few minutes…', 'กำลังเปิดอุปกรณ์ อาจใช้เวลาหลายนาที…'),
  () => api.devices.switchTo(id),
);

async function cloneDevice(d) {
  const r = await act(
    T('正在复制设备数据，请不要关闭 Tigris Droid…', 'Copying device data, keep Tigris Droid open…', 'กำลังคัดลอกข้อมูลอุปกรณ์ อย่าปิด Tigris Droid…'),
    () => api.devices.clone(d.id, `${d.name} (copy)`.slice(0, 40)),
  );
  if (r && r.ok && r.id && !dirty) select_(r.id);
}

const removeDevice = (id) => act(
  T('正在删除…', 'Deleting…', 'กำลังลบ…'),
  () => api.devices.remove(id),
);

// ---------------- 新建 ----------------

const presetName = (key) => (key === 'custom'
  ? T('自定义', 'Custom', 'กำหนดเอง (Custom)') : data.presets[key].model);
const presetOptions = () => Object.keys(data.presets).map((k) => [k, presetName(k)]);

function dropdown(options, value, onchange) {
  const node = el('select', { onchange: (ev) => onchange(ev.target.value) },
    ...options.map(([v, label]) => el('option', { value: String(v), textContent: label })));
  node.value = String(value);
  return node;
}

function toggleCreate() {
  const box = $('createBox');
  if (!box.hidden) { box.hidden = true; return; }
  const name = el('input', {
    type: 'text', maxLength: 40, placeholder: T('设备名称', 'Device name', 'ชื่ออุปกรณ์'),
  });
  const preset = dropdown(presetOptions(), 'pixel9pro', () => {});
  const submit = async () => {
    box.hidden = true;
    const r = await act(T('正在创建…', 'Creating…', 'กำลังสร้าง…'), () => api.devices.create(name.value, preset.value));
    if (r && r.ok && !dirty) select_(r.id);
  };
  box.replaceChildren(
    el('div', { className: 'field' }, el('label', { textContent: T('设备名称', 'Device name', 'ชื่ออุปกรณ์') }), name),
    el('div', { className: 'field' }, el('label', { textContent: T('型号模板', 'Preset', 'โมเดลต้นแบบ') }), preset),
    el('div', { className: 'row' },
      el('button', { type: 'button', className: 'btn primary sm', textContent: T('创建', 'Create', 'สร้าง'), onclick: submit }),
      el('button', {
        type: 'button', className: 'btn ghost sm', textContent: T('取消', 'Cancel', 'ยกเลิก'),
        onclick: () => { box.hidden = true; },
      })),
  );
  box.hidden = false;
  name.focus();
}

// ---------------- 右侧表单 ----------------

function changed(rerender = false) {
  dirty = true;
  if (rerender) render();
  else renderButtons();
}

/** 改了规格就不再是某个型号模板了 */
function setSpec(section, key, value) {
  draft[section][key] = value;
  const wasPreset = draft.preset !== 'custom';
  draft.preset = 'custom';
  changed(wasPreset);
}

function applyPreset(key) {
  draft.preset = key;
  if (key !== 'custom') {
    const p = data.presets[key];
    draft.manufacturer = p.manufacturer;
    draft.model = p.model;
    Object.assign(draft.engine, p.engine, {
      cores: Math.min(p.engine.cores, Math.max(1, data.host.cores - 1)),
    });
    delete draft.engine.autoMemory;
    draft.display.orientationMode = p.display.orientationMode;
  }
  changed(true);
}

const field = (label, control, hint) => el('div', { className: 'field' },
  el('label', {}, label, control),
  hint && el('span', { className: 'sub', textContent: hint }));

const section = (title, ...children) => el('div', { className: 'dm-section' },
  el('h2', { textContent: title }), ...children);
const grid = (...children) => el('div', { className: 'dm-grid' }, ...children);

/** 预置选项里没有当前值时（手改过 / 设置页选的）把它补进去，避免保存时被悄悄改掉 */
function choices(list, value, label) {
  const all = list.some(([v]) => String(v) === String(value)) ? list : [...list, [value, label(value)]];
  return all;
}

function numberSelect(sectionKey, key, values, label) {
  const value = draft[sectionKey][key];
  const options = [[0, T('自动', 'Auto', 'อัตโนมัติ')], ...values.map((v) => [v, label(v)])];
  return dropdown(choices(options, value, label), value, (v) => setSpec(sectionKey, key, Number(v)));
}

function textInput(key, label) {
  return field(label, el('input', {
    type: 'text', maxLength: 40, value: draft[key],
    oninput: (ev) => { draft[key] = ev.target.value; changed(); },
  }));
}

function storageField() {
  const active = selected === data.activeDevice;
  const info = data.dataInfo || {};
  const control = numberSelect('engine', 'dataPartitionGB', [4, 6, 8, 12, 16, 24, 32, 48, 64, 96, 128], (v) => `${v} GB`);
  const expand = el('button', {
    type: 'button', className: 'btn ghost sm', textContent: T('立即扩容', 'Expand now', 'ขยายพื้นที่เดี๋ยวนี้'),
    disabled: busy || !active || !draft.engine.dataPartitionGB, onclick: expandStorage,
  });
  const hint = active
    ? T(`当前 /data：${info.fsGB || 0} GB。只能扩大，不能缩小。`,
      `Current /data: ${info.fsGB || 0} GB. It can grow, not shrink.`,
      `/data ปัจจุบัน: ${info.fsGB || 0} GB ขยายได้อย่างเดียว ลดไม่ได้`)
    : T('下次启动时生效；扩容按钮只对当前设备可用。', 'Applies on next start. Expanding works on the current device only.',
      'มีผลเมื่อเปิดครั้งถัดไป ปุ่มขยายใช้ได้กับเครื่องปัจจุบันเท่านั้น');
  const node = field(T('存储 (/data)', 'Storage (/data)', 'พื้นที่เก็บข้อมูล (/data)'), control, hint);
  node.append(expand);
  return node;
}

async function expandStorage() {
  const want = draft.engine.dataPartitionGB;
  const go = await api.confirm({
    message: T(`把 /data 扩到 ${want} GB？`, `Expand /data to ${want} GB?`, `ขยาย /data เป็น ${want} GB หรือไม่?`),
    detail: T('设备会先关机。', 'The device will be shut down first.', 'อุปกรณ์จะถูกปิดก่อน'),
  });
  if (go.response !== 1) return;
  await act(T('正在扩容…', 'Expanding…', 'กำลังขยายพื้นที่…'), async () => {
    const r = await api.setDataSize(want);
    if (!r.needsReset) return r;
    const reset = await api.confirm({
      type: 'warning',
      message: T('就地扩容做不到，要清空数据后重建吗？', 'Cannot expand in place. Erase data and rebuild?', 'ขยายแบบเก็บข้อมูลไม่ได้ ล้างข้อมูลแล้วสร้างใหม่หรือไม่?'),
      detail: T('这台设备里的应用和存档会被永久删除。', 'Apps and saves on this device will be permanently deleted.',
        'แอปและข้อมูลในอุปกรณ์นี้จะถูกลบถาวร'),
    });
    return reset.response === 1 ? api.resetAndResize(want) : { cancelled: true };
  });
}

function androidField() {
  const apiLevel = draft.engine.androidApi;
  const control = dropdown([['34', 'Android 14'], ['36', 'Android 16']], apiLevel,
    (v) => { draft.engine.androidApi = v; draft.preset = 'custom'; changed(true); });
  const missing = !data.images[apiLevel];
  const node = field(T('Android 版本', 'Android version', 'เวอร์ชัน Android'), control,
    missing ? T('系统镜像还没下载，未下载前会用 Android 14 启动。', 'System image not downloaded; Android 14 is used until it is.',
      'ยังไม่ได้ดาวน์โหลดอิมเมจ ระหว่างนี้จะเปิดด้วย Android 14')
      : T('每个版本的数据互相独立。', 'Each version keeps its own data.', 'แต่ละเวอร์ชันเก็บข้อมูลแยกกัน'));
  if (missing) {
    node.append(el('button', {
      type: 'button', className: 'btn ghost sm', disabled: busy,
      textContent: T('下载系统镜像', 'Download system image', 'ดาวน์โหลดอิมเมจ'),
      onclick: () => act(T('正在下载系统镜像（进度见主窗口）…', 'Downloading system image (progress in the main window)…',
        'กำลังดาวน์โหลดอิมเมจ (ดูความคืบหน้าที่หน้าต่างหลัก)…'), () => api.installPlayImage(apiLevel)),
    }));
  }
  return node;
}

function resolutionFields() {
  const sizes = ['720x1280', '540x960', '1080x1920', '1280x2856', '1440x3120', '1600x2560'];
  const value = draft.engine.renderSize;
  const custom = value !== 'auto' && !sizes.includes(value);
  const options = [['auto', T('自动', 'Auto', 'อัตโนมัติ')], ...sizes.map((s) => [s, s.replace('x', ' × ')]),
    ['custom', T('自定义宽高', 'Custom size', 'กำหนดกว้าง × สูงเอง')]];
  const select = dropdown(options, custom ? 'custom' : value, (v) => {
    // 选「自定义」时先给一个不在列表里的值，下面的宽高框才会出现
    setSpec('engine', 'renderSize', v === 'custom' ? '800x1280' : v);
    render();
  });
  const nodes = [field(T('分辨率', 'Resolution', 'ความละเอียด'), select,
    T('按竖屏填写，横竖由「屏幕方向」决定。', 'Entered as portrait; orientation decides the rest.',
      'ระบุแบบแนวตั้ง ทิศทางจอกำหนดด้านการวางแนว'))];
  if (custom) {
    const [w, h] = value.split('x');
    const side = (index, label, current) => field(label, el('input', {
      type: 'number', min: 320, max: 4096, value: current,
      onchange: (ev) => {
        const parts = draft.engine.renderSize.split('x');
        parts[index] = String(Math.max(320, Math.min(4096, Math.round(Number(ev.target.value) || 0))));
        setSpec('engine', 'renderSize', parts.join('x'));
        render();
      },
    }));
    nodes.push(side(0, T('宽', 'Width', 'กว้าง'), w), side(1, T('高', 'Height', 'สูง'), h));
  }
  return nodes;
}

function renderForm() {
  const maxCores = Math.max(1, data.host.cores - 1);
  const maxMemory = Math.floor((data.host.totalMB * 0.75) / 512) * 512;
  const memory = [2048, 3072, 4096, 6144, 8192, 12288, 16384].filter((v) => !maxMemory || v <= maxMemory);
  const gpu = draft.engine.gpuMode;
  const root = el('input', { type: 'checkbox', className: 'switch', disabled: true, id: 'rootSwitch' });
  const scroll = $('form').scrollTop;
  $('form').replaceChildren(
    section(T('设备', 'Device', 'อุปกรณ์'), grid(
      textInput('name', T('设备名称', 'Device name', 'ชื่ออุปกรณ์')),
      field(T('型号模板', 'Preset', 'โมเดลต้นแบบ'), dropdown(presetOptions(), draft.preset, applyPreset),
        T('选择模板会自动填好下面的规格。', 'A preset fills in the specs below.', 'เลือกรุ่นแล้วสเปกด้านล่างจะถูกกรอกให้')),
    )),
    section(T('硬件', 'Hardware', 'ฮาร์ดแวร์'), grid(
      field(T('CPU 核心', 'CPU cores', 'จำนวนคอร์ CPU'),
        numberSelect('engine', 'cores', Array.from({ length: maxCores }, (_, i) => i + 1), (v) => String(v))),
      field('RAM', numberSelect('engine', 'memoryMB', memory, gb)),
      storageField(),
      field(T('GPU 渲染', 'GPU rendering', 'โหมดเรนเดอร์ GPU'), dropdown(choices([
        ['auto', 'Auto'],
        ['host', T('硬件 (Hardware)', 'Hardware', 'ฮาร์ดแวร์ (Hardware)')],
        ['software', T('软件 (Software)', 'Software', 'ซอฟต์แวร์ (Software)')],
      ], gpu, (v) => v), gpu, (v) => setSpec('engine', 'gpuMode', v))),
    )),
    section(T('屏幕', 'Screen', 'หน้าจอ'), grid(
      ...resolutionFields(),
      field('DPI', el('input', {
        type: 'number', min: 0, max: 640, value: draft.engine.lcdDensity,
        onchange: (ev) => setSpec('engine', 'lcdDensity', Number(ev.target.value) || 0),
      }), T('0 = 自动；范围 120–640', '0 = auto; range 120–640', '0 = อัตโนมัติ ช่วง 120–640')),
      field('FPS', dropdown(data.fpsChoices.map((v) => [v, v === 240
        ? T('最高 (240)', 'Max (240)', 'สูงสุด (240)') : String(v)]), draft.engine.fps,
      (v) => setSpec('engine', 'fps', Number(v)))),
      field(T('屏幕方向', 'Orientation', 'การวางแนวหน้าจอ'), dropdown([
        ['auto', T('跟随应用', 'Follow the app', 'ตามแอป')],
        ['portrait', T('竖屏', 'Portrait', 'แนวตั้ง')],
        ['landscape', T('横屏', 'Landscape', 'แนวนอน')],
      ], draft.display.orientationMode, (v) => setSpec('display', 'orientationMode', v))),
    )),
    section(T('设备信息与系统', 'Identity and system', 'ข้อมูลเครื่องและระบบ'), grid(
      androidField(),
      textInput('manufacturer', T('厂商', 'Manufacturer', 'ผู้ผลิต (Manufacturer)')),
      textInput('model', T('型号', 'Model name', 'ชื่อรุ่น (Model)')),
    ),
    el('p', {
      className: 'note',
      textContent: T('厂商和型号会显示为 Android 里的「设备名称」，应用读到的 Build.MODEL 不变。IMEI 与 Android ID 无法在模拟器里指定；新建的设备会自带新的 Android ID。',
        'Manufacturer and model become the Android "device name"; Build.MODEL seen by apps does not change. IMEI and Android ID cannot be set on this emulator; a newly created device gets its own Android ID.',
        'ผู้ผลิตและรุ่นจะแสดงเป็น "ชื่ออุปกรณ์" ใน Android ส่วน Build.MODEL ที่แอปอ่านได้ไม่เปลี่ยน อีมูเลเตอร์กำหนด IMEI และ Android ID ไม่ได้ อุปกรณ์ที่สร้างใหม่จะได้ Android ID ของตัวเอง'),
    }),
    el('div', { className: 'field switch-field' },
      el('div', {},
        el('label', { htmlFor: 'rootSwitch', textContent: 'Root' }),
        el('span', {
          className: 'sub',
          textContent: T('不可用：当前使用的是 Google Play 系统镜像，无法开启 root。',
            'Unavailable: the Google Play system image does not allow root.',
            'ใช้ไม่ได้: อิมเมจ Google Play ที่ใช้อยู่เปิด root ไม่ได้'),
        })),
      root)),
  );
  if (busy) for (const c of $('form').querySelectorAll('input, select, button')) c.disabled = true;
  $('form').scrollTop = scroll;
}

function renderButtons() {
  $('btnSave').disabled = busy || !dirty;
  $('btnSaveRestart').disabled = busy || selected !== data.activeDevice;
}

function renderList() {
  $('list').replaceChildren(...data.devices.map(card));
}

function render() {
  if (!data) return;
  document.title = `Tigris Droid — ${T('设备管理器', 'Device Manager', 'ตัวจัดการอุปกรณ์')}`;
  $('title').textContent = T('设备管理器', 'Device Manager', 'ตัวจัดการอุปกรณ์');
  $('btnCreate').textContent = T('+ 新建', '+ Create', '+ สร้างใหม่');
  $('btnCreate').disabled = busy;
  $('btnSave').textContent = T('保存', 'Save', 'บันทึก');
  $('btnSaveRestart').textContent = T('保存并重启', 'Save and restart', 'บันทึกและรีสตาร์ท');
  renderList();
  renderForm();
  renderButtons();
}

async function save(restart) {
  const id = selected;
  const input = JSON.parse(JSON.stringify(draft));
  const r = await act(
    restart ? T('正在保存并重启设备…', 'Saving and restarting the device…', 'กำลังบันทึกและรีสตาร์ทอุปกรณ์…')
      : T('正在保存…', 'Saving…', 'กำลังบันทึก…'),
    async () => {
      const res = await api.devices.save(id, input, restart);
      if (res.ok && !res.cancelled) dirty = false;
      return res;
    },
    restart ? '' : T('已保存，下次启动该设备时生效', 'Saved. Applies the next time the device starts',
      'บันทึกแล้ว มีผลเมื่อเปิดอุปกรณ์ครั้งถัดไป'),
  );
  return r;
}

$('btnCreate').addEventListener('click', toggleCreate);
$('btnSave').addEventListener('click', () => save(false));
$('btnSaveRestart').addEventListener('click', () => save(true));
$('form').addEventListener('submit', (ev) => ev.preventDefault());

refresh();
// 状态会在窗口之外变化（托盘、主界面启动应用、空闲回收）；只重画左侧列表，不打断正在编辑的表单
setInterval(async () => {
  if (busy || document.hidden || !data) return;
  const r = await api.devices.list();
  if (!r.ok || busy) return;
  data = r;
  if (!device(selected)) select_(r.activeDevice);
  else renderList();
}, 4000);
