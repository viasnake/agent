use eframe::egui::{self, Button, Color32, RichText, Stroke, Ui, vec2};

const fn rgb(value: u32) -> Color32 {
    let [_, r, g, b] = value.to_be_bytes();
    Color32::from_rgb(r, g, b)
}

pub const BLUE: Color32 = rgb(0x86b9ff);
pub const SUGGESTION: Color32 = rgb(0x1e3f38);
pub const GREEN: Color32 = rgb(0x79d6b3);
pub const RAIL: Color32 = rgb(0x101113);
pub const SIDEBAR: Color32 = rgb(0x161719);
pub const BACKGROUND: Color32 = rgb(0x1c1d20);
pub const REQUEST: Color32 = rgb(0x2a3647);
pub const REPLY: Color32 = rgb(0x26292e);
const INPUT: Color32 = rgb(0x27292d);
pub const TEXT: Color32 = rgb(0xd9dce2);
pub const STRONG: Color32 = rgb(0xf6f7fa);
pub const MUTED: Color32 = rgb(0xa0a5ae);
const BORDER: Color32 = rgb(0x3b3e44);
const BUTTON: Color32 = rgb(0x303237);
pub const HOVER: Color32 = rgb(0x35383e);
pub const SELECTED: Color32 = rgb(0x2b2e33);

pub const RAIL_WIDTH: f32 = 56.;
pub const CONTROL: f32 = 36.;
pub const GUTTER: i8 = 24;
pub const TOP: i8 = 14;
// Logical points only: eframe applies the monitor's native scale and user zoom.
pub const UI: f32 = 13.;
pub const SMALL: f32 = 12.;
pub const BODY: f32 = 14.;
pub const TITLE: f32 = 16.;
pub const HEADING: f32 = 18.;

pub fn message_size(compact: bool) -> f32 {
    if compact { UI } else { BODY }
}

pub fn line_height(size: f32, compact: bool) -> f32 {
    size + if compact { 6. } else { 7. }
}

// Ask the platform for its UI face and Japanese fallback. Font collections can
// contain multiple faces; use the index returned by the platform, not a filename.
fn system_typefaces(mut collection: fontique::Collection) -> egui::FontDefinitions {
    use fontique::{
        Attributes, FallbackKey, FontWeight, GenericFamily, Language, QueryStatus, Script,
        SourceCache,
    };
    let mut cache = SourceCache::default();
    let mut fonts = egui::FontDefinitions::default();
    let base = fonts.families[&egui::FontFamily::Proportional].clone();
    let ja = Language::parse("ja").ok();
    for (family, weight, prefix) in [
        (egui::FontFamily::Proportional, FontWeight::NORMAL, "ui"),
        (bold_family(), FontWeight::SEMI_BOLD, "strong"),
    ] {
        let mut chain = Vec::new();
        let mut query = collection.query(&mut cache);
        query.set_families([GenericFamily::SystemUi]);
        query.set_attributes(Attributes {
            weight,
            ..Default::default()
        });
        query.set_fallbacks(FallbackKey::new(Script::from_bytes(*b"Hani"), ja.as_ref()));
        let mut latin = false;
        let mut japanese = false;
        query.matches_with(|font| {
            let Some(map) = font.charmap() else {
                return QueryStatus::Continue;
            };
            let covers = |c: char| map.map(c).is_some_and(|id| id != 0);
            let ui = !latin && covers('A');
            let jp = !japanese && covers('あ') && covers('日');
            if ui || jp {
                let (blob, _) = font.blob.clone().into_raw_parts();
                let mut data = egui::FontData::from_blob(blob, font.index);
                data.tweak.coords.push(b"wght", weight.value());
                let name = format!("agent-{prefix}-{}", chain.len());
                fonts.font_data.insert(name.clone(), data.into());
                if jp && weight == FontWeight::NORMAL {
                    fonts
                        .families
                        .entry(egui::FontFamily::Monospace)
                        .or_default()
                        .push(name.clone());
                }
                chain.push(name);
                latin |= ui;
                japanese |= jp;
            }
            if latin && japanese {
                QueryStatus::Stop
            } else {
                QueryStatus::Continue
            }
        });
        // Some Latin-only UI fonts have a blank missing-glyph symbol. Keep
        // eframe's fallback chain intact if the Japanese UI cannot be rendered.
        if !japanese && weight == FontWeight::NORMAL {
            return egui::FontDefinitions::default();
        }
        if japanese {
            chain.extend(base.iter().cloned());
            fonts.families.insert(family, chain);
        }
    }
    fonts
}

pub fn bold_family() -> egui::FontFamily {
    egui::FontFamily::Name("agent-bold".into())
}

pub fn style(ctx: &egui::Context) {
    static FONTS: std::sync::LazyLock<egui::FontDefinitions> =
        std::sync::LazyLock::new(|| system_typefaces(fontique::Collection::default()));
    ctx.set_fonts(FONTS.clone());
    ctx.set_theme(egui::Theme::Dark);
    ctx.global_style_mut(|style| {
        let v = &mut style.visuals;
        v.panel_fill = BACKGROUND;
        v.window_fill = SIDEBAR;
        v.window_stroke = Stroke::new(1., BORDER);
        v.disabled_alpha = 0.62;
        v.faint_bg_color = SIDEBAR;
        v.extreme_bg_color = INPUT;
        v.text_edit_bg_color = Some(INPUT);
        v.text_cursor.stroke.color = BLUE;
        v.weak_text_color = Some(MUTED);
        v.selection.bg_fill = rgb(0x374f72);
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
            (&mut w.hovered, HOVER, BORDER),
            (&mut w.active, SELECTED, BLUE),
            (&mut w.open, SELECTED, BORDER),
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
            (egui::TextStyle::Body, UI),
            (egui::TextStyle::Button, UI),
            (egui::TextStyle::Small, SMALL),
            (egui::TextStyle::Heading, TITLE),
        ] {
            style
                .text_styles
                .insert(key, egui::FontId::proportional(size));
        }
    });
}

#[test]
fn missing_system_faces_leave_the_builtin_fonts_intact() {
    let fonts = system_typefaces(fontique::Collection::new(fontique::CollectionOptions {
        system_fonts: false,
        ..Default::default()
    }));
    assert_eq!(fonts.families, egui::FontDefinitions::default().families);
}

#[test]
fn desktop_text_uses_logical_points_at_native_monitor_scales() {
    let ctx = egui::Context::default();
    style(&ctx);
    for scale in [1., 1.5, 2.] {
        let mut input = egui::RawInput::default();
        input
            .viewports
            .get_mut(&egui::ViewportId::ROOT)
            .unwrap()
            .native_pixels_per_point = Some(scale);
        ctx.run_ui(input, |ui| {
            assert_eq!(ui.ctx().pixels_per_point(), scale);
            assert_eq!(egui::TextStyle::Body.resolve(ui.style()).size, 13.);
            assert_eq!(egui::TextStyle::Button.resolve(ui.style()).size, 13.);
            assert_eq!(message_size(false), 14.);
            assert_eq!(CONTROL, 36.);
        })
        .textures_delta
        .clear();
    }
}

#[test]
fn desktop_keeps_the_dark_palette_in_light_mode() {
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

pub fn heading(ui: &Ui, label: &str, size: f32) -> RichText {
    let text = RichText::new(label).size(size).strong();
    if ui.fonts(|fonts| fonts.families().contains(&bold_family())) {
        text.family(bold_family())
    } else {
        text
    }
}

pub fn title(ui: &mut Ui, label: &str) {
    ui.label(heading(ui, label, TITLE));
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
    Chat,
    Monitor,
    Compose,
    Back,
    Sidebar,
    Search,
    Retry,
    Error,
    Check,
    Add,
    Attachments(usize),
    Close,
    Trash,
    More,
    Download,
    Source,
    Preview,
    Send,
    Stop,
    Resume,
    Settings,
}

pub fn sidebar_item(
    ui: &mut Ui,
    enabled: bool,
    selected: bool,
    label: &str,
    height: f32,
) -> egui::Response {
    let text = RichText::new(label)
        .size(UI)
        .color(if selected { STRONG } else { TEXT });
    let item = Button::selectable(selected, text).min_size(vec2(ui.available_width(), height));
    let item = if selected {
        item.fill(SELECTED).stroke(Stroke::NONE)
    } else {
        item
    };
    let response = ui.add_enabled(enabled, item);
    focus_ring(ui, &response);
    response
}

pub fn focus_ring(ui: &Ui, response: &egui::Response) {
    if response.has_focus() {
        ui.painter().rect_stroke(
            response.rect,
            8,
            Stroke::new(1.5, BLUE),
            egui::StrokeKind::Inside,
        );
    }
}

pub fn tab(ui: &mut Ui, icon: Icon, label: &str, selected: bool) -> egui::Response {
    let mut tab = Button::selectable(selected, "").min_size(vec2(CONTROL, CONTROL));
    if selected {
        tab = tab.fill(REQUEST).stroke(Stroke::NONE);
    }
    let response = ui.add(tab);
    focus_ring(ui, &response);
    response.widget_info(|| {
        egui::WidgetInfo::selected(egui::Role::Button, ui.is_enabled(), selected, label)
    });
    let color = if selected {
        BLUE
    } else if response.hovered() {
        STRONG
    } else {
        MUTED
    };
    glyph(ui.painter(), icon, response.rect.center(), color);
    response.on_hover_text(label)
}

pub fn icon(ui: &mut Ui, icon: Icon, label: &str) -> egui::Response {
    let primary = matches!(
        icon,
        Icon::Send | Icon::Stop | Icon::Resume | Icon::Settings
    );
    let button = if primary {
        quiet("").corner_radius(CONTROL / 2.)
    } else {
        quiet("")
    };
    let response = ui.add(button.min_size(vec2(CONTROL, CONTROL)));
    response.widget_info(|| egui::WidgetInfo::labeled(egui::Role::Button, ui.is_enabled(), label));
    let center = response.rect.center();
    let paint = ui.painter();
    let color = if primary && !ui.is_enabled() {
        paint.circle_filled(center, 17., HOVER);
        TEXT
    } else if primary {
        let fill = if matches!(icon, Icon::Stop) {
            STRONG
        } else {
            BLUE
        };
        let radius = if response.is_pointer_button_down_on() {
            15.
        } else {
            17.
        };
        paint.circle_filled(
            center,
            radius,
            if response.hovered() {
                fill.gamma_multiply(1.12)
            } else {
                fill
            },
        );
        RAIL
    } else if response.hovered() || response.has_focus() {
        STRONG
    } else {
        ui.visuals().text_color()
    };
    glyph(paint, icon, center, color);
    response.on_hover_text(label).on_disabled_hover_text(label)
}

pub fn glyph(paint: &egui::Painter, icon: Icon, center: egui::Pos2, color: Color32) {
    let stroke = Stroke::new(1.6, color);
    let line = |a, b| paint.line_segment([center + a, center + b], stroke);
    match icon {
        Icon::Chat => {
            let rect = egui::Rect::from_center_size(center, vec2(19., 17.));
            let corners = egui::CornerRadius {
                sw: 1,
                ..egui::CornerRadius::same(5)
            };
            paint.rect_stroke(rect, corners, stroke, egui::StrokeKind::Inside);
            line(vec2(-4., -2.), vec2(4., -2.));
            line(vec2(-4., 2.), vec2(1., 2.));
        }
        Icon::Monitor => {
            let rect = egui::Rect::from_center_size(center - vec2(0., 2.), vec2(20., 15.));
            paint.rect_stroke(rect, 3, stroke, egui::StrokeKind::Inside);
            line(vec2(0., 5.), vec2(0., 8.));
            line(vec2(-5., 8.), vec2(5., 8.));
        }
        Icon::Compose => {
            let points = [
                (0., -7.),
                (-5., -7.),
                (-7., -6.),
                (-8., -4.),
                (-8., 5.),
                (-7., 7.),
                (-5., 8.),
                (4., 8.),
                (6., 7.),
                (7., 5.),
                (7., 0.),
            ];
            paint.add(egui::Shape::line(
                points.map(|(x, y)| center + vec2(x, y)).to_vec(),
                stroke,
            ));
            paint.line_segment(
                [center + vec2(-2., 2.), center + vec2(7., -7.)],
                Stroke::new(2.6, color),
            );
        }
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
        Icon::Error => {
            paint.circle_stroke(center, 8., stroke);
            line(vec2(0., -4.), vec2(0., 1.));
            paint.circle_filled(center + vec2(0., 4.), 1., color);
        }
        Icon::Check => {
            line(vec2(-7., 0.), vec2(-2., 5.));
            line(vec2(-2., 5.), vec2(7., -5.));
        }
        Icon::Retry => {
            let arc = (0..=24)
                .map(|i| center + egui::Vec2::angled(0.45 + i as f32 * 0.21) * 8.)
                .collect();
            paint.add(egui::Shape::line(arc, stroke));
            line(vec2(6., -10.), vec2(6., -5.));
            line(vec2(6., -5.), vec2(1., -5.));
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
        Icon::Trash => {
            line(vec2(-7., -5.), vec2(7., -5.));
            line(vec2(-2., -8.), vec2(2., -8.));
            paint.add(egui::Shape::line(
                vec![
                    center + vec2(-5., -3.),
                    center + vec2(-4., 7.),
                    center + vec2(4., 7.),
                    center + vec2(5., -3.),
                ],
                stroke,
            ));
            for x in [-1.5, 1.5] {
                line(vec2(x, -1.5), vec2(x, 4.));
            }
        }
        Icon::More => {
            for x in [-6., 0., 6.] {
                paint.circle_filled(center + vec2(x, 0.), 1.7, color);
            }
        }
        Icon::Source => {
            line(vec2(-5., -5.), vec2(-10., 0.));
            line(vec2(-10., 0.), vec2(-5., 5.));
            line(vec2(5., -5.), vec2(10., 0.));
            line(vec2(10., 0.), vec2(5., 5.));
            line(vec2(2., -8.), vec2(-2., 8.));
        }
        Icon::Preview => {
            for y in [-1., 1.] {
                paint.add(egui::epaint::CubicBezierShape::from_points_stroke(
                    [
                        center - vec2(10., 0.),
                        center + vec2(-5., 9. * y),
                        center + vec2(5., 9. * y),
                        center + vec2(10., 0.),
                    ],
                    false,
                    Color32::TRANSPARENT,
                    stroke,
                ));
            }
            paint.circle_stroke(center, 2.8, stroke);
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
            paint.circle_stroke(center, 3., stroke);
            let edge = (0..32)
                .map(|i| {
                    let angle = (i as f32 - 0.5) * std::f32::consts::TAU / 32.;
                    let radius = if i % 4 < 2 { 9. } else { 7. };
                    center + egui::Vec2::angled(angle) * radius
                })
                .collect();
            paint.add(egui::Shape::closed_line(edge, stroke));
        }
    }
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
