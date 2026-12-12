// Settings menu text (Chinese, English) and layout CSS.
// CSS uses only var(--threedog-*) variables, no colors or fonts; a game overrides these classes with ui.css.

export const STRINGS = {
  'zh-CN': {
    'settings.title': '设置', 'settings.action': '菜单', 'title.settings': '设置', 'module.settings': '设置',
    'settings.graphics': '画质', 'settings.audio': '声音', 'settings.controls': '按键', 'settings.language': '语言',
    'settings.quality': '画质预设', 'settings.quality.low': '低', 'settings.quality.medium': '中', 'settings.quality.high': '高', 'settings.quality.ultra': '超高', 'settings.quality.custom': '自定义', 'settings.quality.auto': '自动',
    'settings.autoExposure': '自动曝光', 'settings.reflections': '屏幕反射', 'settings.lut': '调色', 'settings.vignette': '暗角', 'settings.grain': '颗粒', 'settings.outline': '描边', 'settings.upscale': '边缘放大', 'settings.dof': '景深', 'settings.level.low': '低', 'settings.level.medium': '中', 'settings.level.high': '高', 'settings.level.ultra': '超高',
    'settings.lightShadows': '灯的阴影', 'settings.fog': '体积雾', 'settings.gi': '全局光照', 'settings.reflectionProbes': '反射', 'settings.decals': '贴花', 'settings.particles': '粒子', 'settings.weather': '雨雪', 'settings.terrain': '地形细节',
    'settings.renderScale': '渲染精度', 'settings.shadows': '阴影', 'settings.antialias': '抗锯齿', 'settings.rayTracing': '光线追踪', 'settings.upscaler': '超分', 'settings.upscaler.auto': '自动', 'settings.upscaler.off': '关', 'settings.upscaler.dlss': 'DLSS', 'settings.upscaler.fsr3': 'FSR 3', 'settings.aa.off': '关', 'settings.aa.fxaa': 'FXAA', 'settings.aa.msaa': 'MSAA', 'settings.aa.taa': 'TAA', 'settings.bloom': '泛光', 'settings.ao': '环境光遮蔽',
    'settings.viewDistance': '视距', 'settings.density': '植被密度',
    'settings.vol.master': '总音量', 'settings.vol.music': '音乐', 'settings.vol.sfx': '音效', 'settings.vol.ambience': '环境音', 'settings.vol.ui': '界面音',
    'settings.pressKey': '请按一个键…', 'settings.unbound': '未绑定', 'settings.rebindHint': '点击按键后按下新键，Esc 取消。',
    'settings.resetKeys': '恢复默认按键', 'settings.padDeadzone': '手柄摇杆死区',
    'settings.saves': '存档', 'settings.exportSave': '导出存档', 'settings.importSave': '导入存档', 'settings.noSaves': '还没有存档。',
    'settings.saveHint': '导出会下载一个 .json 文件（含附件，如照片）；换设备或浏览器数据丢失后，用"导入存档"恢复。',
    'settings.langName.zh-CN': '简体中文', 'settings.langName.en': 'English',
    'settings.game': '游戏', 'settings.resume': '继续游戏', 'settings.load': '读档', 'settings.toTitle': '回到标题',
    'settings.camera': '镜头', 'settings.sensitivity': '鼠标灵敏度', 'settings.invertY': '反转 Y 轴', 'settings.fov': '视野',
    'settings.options': '选项',
  },
  en: {
    'title.settings': 'Settings', 'module.settings': 'settings',
    'settings.title': 'Settings', 'settings.action': 'Menu',
    'settings.graphics': 'Graphics', 'settings.audio': 'Audio', 'settings.controls': 'Controls', 'settings.language': 'Language',
    'settings.quality': 'Quality preset', 'settings.quality.low': 'Low', 'settings.quality.medium': 'Medium', 'settings.quality.high': 'High', 'settings.quality.ultra': 'Ultra', 'settings.quality.custom': 'Custom', 'settings.quality.auto': 'Auto',
    'settings.autoExposure': 'Auto exposure', 'settings.reflections': 'Screen reflections', 'settings.lut': 'Color grading', 'settings.vignette': 'Vignette', 'settings.grain': 'Film grain', 'settings.outline': 'Outline', 'settings.upscale': 'Edge-aware upscale', 'settings.dof': 'Depth of field', 'settings.level.low': 'Low', 'settings.level.medium': 'Medium', 'settings.level.high': 'High', 'settings.level.ultra': 'Ultra',
    'settings.lightShadows': 'Lamp shadows', 'settings.fog': 'Volumetric fog', 'settings.gi': 'Global illumination', 'settings.reflectionProbes': 'Reflections', 'settings.decals': 'Decals', 'settings.particles': 'Particles', 'settings.weather': 'Rain and snow', 'settings.terrain': 'Terrain detail',
    'settings.renderScale': 'Render scale', 'settings.shadows': 'Shadows', 'settings.antialias': 'Anti-aliasing', 'settings.rayTracing': 'Ray tracing', 'settings.upscaler': 'Upscaler', 'settings.upscaler.auto': 'Auto', 'settings.upscaler.off': 'Off', 'settings.upscaler.dlss': 'DLSS', 'settings.upscaler.fsr3': 'FSR 3', 'settings.aa.off': 'Off', 'settings.aa.fxaa': 'FXAA', 'settings.aa.msaa': 'MSAA', 'settings.aa.taa': 'TAA', 'settings.bloom': 'Bloom', 'settings.ao': 'Ambient occlusion',
    'settings.viewDistance': 'View distance', 'settings.density': 'Vegetation density',
    'settings.vol.master': 'Master volume', 'settings.vol.music': 'Music', 'settings.vol.sfx': 'Sound effects', 'settings.vol.ambience': 'Ambience', 'settings.vol.ui': 'Interface',
    'settings.pressKey': 'Press a key…', 'settings.unbound': 'Unbound', 'settings.rebindHint': 'Click a key, then press the new one. Esc cancels.',
    'settings.resetKeys': 'Reset to defaults', 'settings.padDeadzone': 'Gamepad stick dead zone',
    'settings.saves': 'Saves', 'settings.exportSave': 'Export save', 'settings.importSave': 'Import save', 'settings.noSaves': 'No saves yet.',
    'settings.saveHint': 'Export downloads a .json file (attachments such as photos included). Use "Import save" to restore it on another device or after browser data is lost.',
    'settings.langName.zh-CN': '简体中文', 'settings.langName.en': 'English',
    'settings.game': 'Game', 'settings.resume': 'Resume', 'settings.load': 'Load', 'settings.toTitle': 'Back to title',
    'settings.camera': 'Camera', 'settings.sensitivity': 'Mouse sensitivity', 'settings.invertY': 'Invert Y', 'settings.fov': 'Field of view',
    'settings.options': 'Options',
  },
};

export const CSS = `
.threedog-win-settings{box-sizing:border-box;width:min(560px,calc(100% - 32px));max-height:min(80%,640px)}
.threedog-tabs{display:flex;flex-wrap:wrap;gap:6px;margin:0 0 10px;padding-bottom:10px;border-bottom:1px solid var(--threedog-line)}
.threedog-tab.is-active,.threedog-seg .threedog-btn.is-active,.threedog-set-toggle.is-active{border-color:var(--threedog-accent);color:var(--threedog-accent)}
.threedog-set-row{justify-content:space-between;flex-wrap:wrap;min-height:36px}
.threedog-set-label{flex:1 1 140px;min-width:0}
.threedog-set-ctl{display:flex;align-items:center;gap:8px;flex:0 1 auto;justify-content:flex-end;flex-wrap:wrap}
.threedog-seg{display:inline-flex;flex-wrap:wrap;gap:4px}
.threedog-seg .threedog-btn:disabled{opacity:.5;cursor:default}
.threedog-range{width:min(180px,40%);accent-color:var(--threedog-accent)}
.threedog-set-val{min-width:3.6em;text-align:right;font-variant-numeric:tabular-nums;color:var(--threedog-muted);font-size:12px}
.threedog-key{min-width:72px;font-variant-numeric:tabular-nums}
.threedog-key.is-waiting{border-color:var(--threedog-accent);color:var(--threedog-accent)}
.threedog-key.is-conflict{border-style:dashed}
.threedog-set-note{color:var(--threedog-muted);font-size:12px;margin:8px 0}
.threedog-set-foot{display:flex;justify-content:flex-end;margin-top:8px}
`;

const pct = v => Math.round(v * 100) + '%';
/** Value shown beside a slider */
export const formatValue = (key, v) => key.startsWith('vol.') || key === 'density' || key === 'renderScale' ? pct(v)
  : key === 'camera.sensitivity' ? '×' + (+v).toFixed(2) : key === 'camera.fov' ? v + '°' : String(v);
