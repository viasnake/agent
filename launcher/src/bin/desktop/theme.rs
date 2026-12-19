use eframe::egui::{self, Button, Color32, RichText, Stroke, Ui, vec2};

const fn rgb(value: u32) -> Color32 {
    let [_, r, g, b] = value.to_be_bytes();
    Color32::from_rgb(r, g, b)
}

// One Dark Pro: https://github.com/Binaryify/OneDark-Pro/blob/master/themes/OneDark-Pro.json
pub const BLUE: Color32 = rgb(0x61afef);
pub const GREEN: Color32 = rgb(0x98c379);
pub const SIDEBAR: Color32 = rgb(0x21252b);
pub const BACKGROUND: Color32 = rgb(0x282c34);
pub const REQUEST: Color32 = rgb(0x2c313c);
const INPUT: Color32 = rgb(0x1d1f23);
pub const TEXT: Color32 = rgb(0xabb2bf);
pub const STRONG: Color32 = rgb(0xd7dae0);
pub const MUTED: Color32 = rgb(0x9da5b4);
const BORDER: Color32 = rgb(0x3e4452);
const BUTTON: Color32 = rgb(0x30333d);
const HOVER: Color32 = rgb(0x404754);
const SELECTED: Color32 = rgb(0x2c313a);

pub const CONTROL: f32 = 36.;
pub const GUTTER: i8 = 24;
pub const TOP: i8 = 16;
pub const TITLE: f32 = 18.;

// Use the same local UI face for Japanese and Latin text. Keep eframe's
// fallback chain when the language pack is unavailable.
#[cfg(any(windows, target_os = "macos"))]
fn system_typeface(ctx: &egui::Context) {
    #[cfg(windows)]
    let (file, bold, index) = {
        let Some(root) = std::env::var_os("SystemRoot") else {
            return;
        };
        let root = std::path::PathBuf::from(root).join("Fonts");
        (root.join("YuGothM.ttc"), root.join("YuGothB.ttc"), 1)
    };
    #[cfg(target_os = "macos")]
    let (file, bold, index) = (
        std::path::PathBuf::from("/System/Library/Fonts/ヒラギノ角ゴシック W3.ttc"),
        std::path::PathBuf::from("/System/Library/Fonts/ヒラギノ角ゴシック W6.ttc"),
        0,
    );
    if let Ok(bytes) = std::fs::read(file) {
        let mut data = egui::FontData::from_owned(bytes);
        data.index = index;
        let mut fonts = egui::FontDefinitions::default();
        fonts.font_data.insert("agent-ui".into(), data.into());
        fonts
            .families
            .entry(egui::FontFamily::Proportional)
            .or_default()
            .insert(0, "agent-ui".into());
        if let Ok(bytes) = std::fs::read(bold) {
            let mut face = egui::FontData::from_owned(bytes);
            face.index = index;
            let mut names = fonts.families[&egui::FontFamily::Proportional].clone();
            fonts.font_data.insert("agent-bold".into(), face.into());
            names.insert(0, "agent-bold".into());
            fonts.families.insert(bold_family(), names);
        }
        fonts
            .families
            .entry(egui::FontFamily::Monospace)
            .or_default()
            .insert(1, "agent-ui".into());
        ctx.set_fonts(fonts);
    }
}

pub fn bold_family() -> egui::FontFamily {
    egui::FontFamily::Name("agent-bold".into())
}

pub fn style(ctx: &egui::Context) {
    #[cfg(any(windows, target_os = "macos"))]
    system_typeface(ctx);
    ctx.set_theme(egui::Theme::Dark);
    ctx.global_style_mut(|style| {
        let v = &mut style.visuals;
        v.panel_fill = BACKGROUND;
        v.window_fill = SIDEBAR;
        v.window_stroke = Stroke::new(1., BORDER);
        v.faint_bg_color = SIDEBAR;
        v.extreme_bg_color = INPUT;
        v.text_edit_bg_color = Some(INPUT);
        v.text_cursor.stroke.color = BLUE;
        v.weak_text_color = Some(MUTED);
        v.selection.bg_fill = SELECTED;
        v.selection.stroke = Stroke::new(1.5, BLUE);
        v.hyperlink_color = BLUE;
        v.warn_fg_color = rgb(0xe5c07b);
        v.error_fg_color = rgb(0xff616e);
        let w = &mut v.widgets;
        w.noninteractive.fg_stroke = Stroke::new(1., TEXT);
        w.noninteractive.bg_stroke = Stroke::new(1., BORDER);
        w.noninteractive.bg_fill = BACKGROUND;
        for (widget, fill, border) in [
            (&mut w.inactive, BUTTON, BORDER),
            (&mut w.hovered, HOVER, BLUE),
            (&mut w.active, SELECTED, BLUE),
            (&mut w.open, SELECTED, BLUE),
        ] {
            widget.fg_stroke = Stroke::new(1.4, STRONG);
            widget.bg_fill = fill;
            widget.weak_bg_fill = fill;
            widget.bg_stroke = Stroke::new(1., border);
            widget.corner_radius = 8.into();
            widget.expansion = 0.;
        }
        style.spacing.item_spacing = vec2(8., 8.);
        style.spacing.button_padding = vec2(10., 6.);
        style.spacing.interact_size.y = 28.;
        style.spacing.window_margin = egui::Margin::same(20);
        style.spacing.menu_margin = egui::Margin::same(8);
        style.visuals.window_corner_radius = 12.into();
        style.animation_time = 0.1;
        style.visuals.interact_cursor = Some(egui::CursorIcon::PointingHand);
        for (key, size) in [
            (egui::TextStyle::Body, 15.),
            (egui::TextStyle::Button, 15.),
            (egui::TextStyle::Small, 13.),
            (egui::TextStyle::Heading, TITLE),
        ] {
            style
                .text_styles
                .insert(key, egui::FontId::proportional(size));
        }
    });
}

#[test]
fn desktop_keeps_one_dark_pro_when_the_system_uses_light_mode() {
    let ctx = egui::Context::default();
    style(&ctx);
    let mut frame = ctx.run_ui(
        egui::RawInput {
            system_theme: Some(egui::Theme::Light),
            ..Default::default()
        },
        |ui| {
            assert_eq!(ui.ctx().theme(), egui::Theme::Dark);
            assert_eq!(ui.visuals().panel_fill, BACKGROUND);
            assert_eq!(ui.visuals().text_color(), TEXT);
            assert_eq!(ui.visuals().text_edit_bg_color(), INPUT);
            assert_eq!(ui.visuals().hyperlink_color, BLUE);
        },
    );
    frame.textures_delta.clear();
}

pub fn form(ui: &mut Ui) {
    let spacing = ui.spacing_mut();
    spacing.item_spacing = vec2(12., 16.);
    spacing.button_padding = vec2(14., 6.);
    spacing.interact_size.y = CONTROL;
}

pub fn menu(ui: &mut Ui) {
    let spacing = ui.spacing_mut();
    spacing.item_spacing = vec2(8., 4.);
    spacing.button_padding = vec2(12., 6.);
    spacing.interact_size.y = CONTROL;
}

pub fn title(ui: &mut Ui, label: &str) {
    ui.label(RichText::new(label).size(TITLE).strong());
}

pub fn modal(ctx: &egui::Context, id: &'static str) -> egui::Modal {
    egui::Modal::new(egui::Id::unique(id)).frame(egui::Frame::window(&ctx.global_style()))
}

pub fn primary(ui: &mut Ui, enabled: bool, label: &str) -> egui::Response {
    let button = if enabled {
        Button::new(RichText::new(label).color(ui.visuals().extreme_bg_color))
            .fill(ui.visuals().hyperlink_color)
    } else {
        Button::new(label)
    };
    ui.add_enabled(enabled, button.min_size(vec2(80., CONTROL)))
}

pub fn danger(ui: &mut Ui, enabled: bool, label: &str) -> egui::Response {
    ui.add_enabled(
        enabled,
        Button::new(RichText::new(label).color(ui.visuals().error_fg_color)).fill(SIDEBAR),
    )
}

pub fn quiet(label: impl Into<egui::WidgetText>) -> Button<'static> {
    Button::new(label.into())
        .frame_when_inactive(false)
        .min_size(vec2(0., 36.))
}

pub enum Icon {
    Back,
    Sidebar,
    Search,
    Add,
    Attachments(usize),
    Close,
    More,
    Download,
    Send,
    Stop,
    Resume,
    Settings,
}

pub fn icon(ui: &mut Ui, icon: Icon, label: &str) -> egui::Response {
    let primary = matches!(
        icon,
        Icon::Send | Icon::Stop | Icon::Resume | Icon::Settings
    );
    let button = if primary {
        Button::new("").corner_radius(CONTROL / 2.)
    } else {
        quiet("")
    };
    let response = ui.add(button.min_size(vec2(CONTROL, CONTROL)));
    response.widget_info(|| egui::WidgetInfo::labeled(egui::Role::Button, ui.is_enabled(), label));
    let center = response.rect.center();
    let paint = ui.painter();
    let color = if primary && ui.is_enabled() {
        let fill = if matches!(icon, Icon::Stop) {
            STRONG
        } else {
            BLUE
        };
        paint.circle_filled(center, CONTROL / 2. - 1., fill);
        INPUT
    } else {
        ui.style().interact(&response).fg_stroke.color
    };
    let stroke = Stroke::new(1.6, color);
    let line = |a, b| paint.line_segment([center + a, center + b], stroke);
    match icon {
        Icon::Back => {
            line(vec2(-7., 0.), vec2(8., 0.));
            line(vec2(-7., 0.), vec2(-1., -6.));
            line(vec2(-7., 0.), vec2(-1., 6.));
        }
        Icon::Sidebar => {
            let rect = egui::Rect::from_center_size(center, vec2(18., 16.));
            paint.rect_stroke(rect, 3, stroke, egui::StrokeKind::Inside);
            line(vec2(-3., -7.), vec2(-3., 7.));
        }
        Icon::Search => {
            paint.circle_stroke(center - vec2(1.5, 1.5), 6., stroke);
            line(vec2(3., 3.), vec2(8., 8.));
        }
        Icon::Add => {
            line(vec2(0., -7.), vec2(0., 7.));
            line(vec2(-7., 0.), vec2(7., 0.));
        }
        Icon::Attachments(count) => {
            let page = egui::Rect::from_center_size(center + vec2(1., 1.), vec2(18., 20.));
            paint.rect_stroke(page, 2., stroke, egui::StrokeKind::Inside);
            line(vec2(-11., 7.), vec2(-11., -12.));
            line(vec2(-11., -12.), vec2(6., -12.));
            paint.text(
                page.center(),
                egui::Align2::CENTER_CENTER,
                count.to_string(),
                egui::FontId::proportional(12.),
                color,
            );
        }
        Icon::Close => {
            line(vec2(-5., -5.), vec2(5., 5.));
            line(vec2(-5., 5.), vec2(5., -5.));
        }
        Icon::More => {
            for x in [-6., 0., 6.] {
                paint.circle_filled(center + vec2(x, 0.), 1.7, color);
            }
        }
        Icon::Download => {
            line(vec2(0., -8.), vec2(0., 3.));
            line(vec2(-5., -2.), vec2(0., 3.));
            line(vec2(5., -2.), vec2(0., 3.));
            line(vec2(-8., 4.), vec2(-8., 8.));
            line(vec2(-8., 8.), vec2(8., 8.));
            line(vec2(8., 8.), vec2(8., 4.));
        }
        Icon::Send => {
            line(vec2(0., 8.), vec2(0., -7.));
            line(vec2(-7., 0.), vec2(0., -7.));
            line(vec2(0., -7.), vec2(7., 0.));
        }
        Icon::Stop => {
            paint.rect_filled(
                egui::Rect::from_center_size(center, vec2(13., 13.)),
                2,
                color,
            );
        }
        Icon::Resume => {
            paint.add(egui::Shape::convex_polygon(
                vec![
                    center + vec2(-5., -8.),
                    center + vec2(8., 0.),
                    center + vec2(-5., 8.),
                ],
                color,
                Stroke::NONE,
            ));
        }
        Icon::Settings => {
            paint.circle_stroke(center, 6.5, stroke);
            paint.circle_stroke(center, 2.5, stroke);
            for i in 0..8 {
                let dir = egui::Vec2::angled(i as f32 * std::f32::consts::FRAC_PI_4);
                line(dir * 6.5, dir * 9.);
            }
        }
    }
    response.on_hover_text(label)
}

pub fn lock(ui: &mut Ui) {
    let (rect, _) = ui.allocate_exact_size(vec2(14., 16.), egui::Sense::hover());
    let c = rect.center();
    let stroke = Stroke::new(1.4, MUTED);
    let shackle = egui::Rect::from_center_size(c - vec2(0., 3.), vec2(8., 9.));
    let body = egui::Rect::from_center_size(c + vec2(0., 3.), vec2(13., 9.));
    ui.painter()
        .rect_stroke(shackle, 4, stroke, egui::StrokeKind::Inside);
    ui.painter()
        .rect(body, 2, BACKGROUND, stroke, egui::StrokeKind::Inside);
}

pub fn dot(ui: &mut Ui, color: Color32) {
    let (r, _) = ui.allocate_exact_size(vec2(8., 8.), egui::Sense::hover());
    ui.painter().circle_filled(r.center(), 3.5, color);
}
