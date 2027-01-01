use crate::{
    api::{Status, Summary, View},
    conversation, theme,
};
use eframe::egui::{self, Ui, vec2};
use std::cmp::Reverse;
use time::{OffsetDateTime, UtcOffset};
use uuid::Uuid;

pub(super) const HEIGHT: f32 = 34.;

// The list arrives in server order. A newer HTTP or SSE snapshot can move the
// open conversation without changing selection, scroll state or scoped drafts.
pub(super) fn update(rows: &mut [Summary], current: &Summary) {
    let Some(row) = rows.iter_mut().find(|r| r.id == current.id) else {
        return;
    };
    if current.activity_at < row.activity_at {
        return;
    }
    let moved = row.activity_at != current.activity_at;
    row.clone_from(current);
    if moved {
        rows.sort_by_key(|r| Reverse(r.activity_at));
    }
}

pub(super) struct Stamp {
    short: String,
    pub full: String,
}

pub(super) fn timestamp(ms: i64) -> Option<Stamp> {
    if ms <= 0 {
        return None;
    }
    let instant = OffsetDateTime::from_unix_timestamp(ms / 1000).ok()?;
    let now = OffsetDateTime::now_utc();
    // Resolve each date's own offset: an older message can be on the other side of DST.
    let (when, today, suffix) = match (
        UtcOffset::local_offset_at(instant),
        UtcOffset::local_offset_at(now),
    ) {
        (Ok(offset), Ok(current)) => (instant.to_offset(offset), now.to_offset(current), ""),
        _ => (instant, now, " UTC"),
    };
    Some(stamp(when, today, suffix))
}

fn stamp(when: OffsetDateTime, today: OffsetDateTime, suffix: &str) -> Stamp {
    let year = when.year();
    let month = when.month() as u8;
    let day = when.day();
    let time = format!("{:02}:{:02}", when.hour(), when.minute());
    let short = if when.date() == today.date() {
        time.clone()
    } else if Some(when.date()) == today.date().previous_day() {
        "昨日".to_owned()
    } else if year == today.year() {
        format!("{month}/{day}")
    } else {
        format!("{year}/{month}")
    };
    Stamp {
        short,
        full: format!("{year}/{month:02}/{day:02} {time}{suffix}"),
    }
}

pub(super) enum Action {
    Select(Uuid),
    Remove(Uuid),
}

pub(super) fn row(
    ui: &mut Ui,
    row: &Summary,
    selected: bool,
    view: Option<&View>,
    draft: bool,
    enabled: bool,
    removable: bool,
) -> Option<Action> {
    let (rect, _) =
        ui.allocate_exact_size(vec2(ui.available_width(), HEIGHT), egui::Sense::hover());
    // The two hit boxes never overlap, and follow the UUID, not its current list index.
    let mut target = rect;
    target.min.x = target.max.x - 32.;
    let mut main = rect;
    main.max.x = target.min.x;
    let sense = |enabled| {
        if enabled {
            egui::Sense::click()
        } else {
            egui::Sense::hover()
        }
    };
    let open = ui.interact(
        main,
        ui.make_persistent_id(("open", row.id)),
        sense(enabled),
    );
    let remove = ui.interact(
        target,
        ui.make_persistent_id(("remove", row.id)),
        sense(removable),
    );
    let (status, color) = conversation::status(ui, row.status, view);
    let time = timestamp(row.activity_at);
    let full = time.as_ref().map_or("", |t| t.full.as_str());
    open.widget_info(|| {
        egui::WidgetInfo::selected(
            egui::Role::Button,
            enabled,
            selected,
            format!(
                "{} {status} {full}{}",
                row.title,
                if draft { " 下書き" } else { "" }
            ),
        )
    });
    remove.widget_info(|| {
        egui::WidgetInfo::labeled(
            egui::Role::Button,
            removable,
            format!("「{}」を削除", row.title),
        )
    });
    let paint = ui.painter_at(rect);
    let hover = open.hovered() || remove.hovered();
    if selected || hover {
        paint.rect_filled(
            rect,
            8,
            if selected {
                theme::SELECTED
            } else {
                theme::HOVER
            },
        );
    }
    theme::focus_ring(ui, &open);
    theme::focus_ring(ui, &remove);
    let mut right = rect.right() - 9.;
    let show_trash = hover || open.has_focus() || remove.has_focus();
    if show_trash {
        let color = if remove.hovered() || remove.has_focus() {
            ui.visuals().error_fg_color
        } else {
            theme::MUTED
        };
        theme::glyph(&paint, theme::Icon::Trash, target.center(), color);
        right = target.left() - 4.;
    }
    let mut note = |label: &str, color| {
        let bounds = paint.text(
            egui::pos2(right, rect.center().y),
            egui::Align2::RIGHT_CENTER,
            label,
            egui::FontId::proportional(theme::SMALL),
            color,
        );
        right = bounds.left() - 7.;
    };
    if !show_trash
        && !draft
        && !matches!(row.status, Status::Stopping | Status::Interrupted)
        && !view.is_some_and(|v| v.question().is_some())
        && let Some(time) = &time
    {
        note(&time.short, theme::MUTED);
    }
    if draft {
        note("下書き", ui.visuals().hyperlink_color);
    }
    if row.status == Status::Running {
        paint.circle_filled(egui::pos2(right - 4., rect.center().y), 3.5, color);
        right -= 15.;
    } else if row.status != Status::Idle || view.is_some_and(|v| v.question().is_some()) {
        note(status, color);
    }
    let title_color = if selected || hover {
        theme::STRONG
    } else {
        theme::TEXT
    };
    let mut job = egui::text::LayoutJob::simple_singleline(
        row.title.replace(['\r', '\n'], " "),
        egui::FontId::proportional(theme::UI),
        title_color,
    );
    job.wrap.max_width = (right - rect.left() - 10.).max(1.);
    job.wrap.max_rows = 1;
    job.wrap.break_anywhere = true;
    let title = paint.layout_job(job);
    paint.galley(
        rect.left_center() + vec2(10., -title.size().y * 0.5),
        title,
        title_color,
    );
    let open = open.on_hover_ui(|ui| {
        ui.label(&row.title);
        if !full.is_empty() {
            ui.weak(format!("最終更新：{full}"));
        }
        if row.status != Status::Idle {
            ui.colored_label(color, status);
        }
    });
    let remove = remove.on_hover_text("セッションを削除");
    if removable && remove.clicked() {
        Some(Action::Remove(row.id))
    } else if enabled && open.clicked() {
        Some(Action::Select(row.id))
    } else {
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use time::macros::datetime;

    #[test]
    fn local_calendar_not_elapsed_hours_controls_the_stamp() {
        let today = datetime!(2027-01-01 00:01 +09:00);
        assert_eq!(stamp(today, today, "").short, "00:01");
        let recent = stamp(datetime!(2026-12-31 23:59 +09:00), today, "");
        assert_eq!(recent.short, "昨日");
        assert_eq!(recent.full, "2026/12/31 23:59");
        assert_eq!(
            stamp(datetime!(2026-12-30 12:00 +09:00), today, "").short,
            "2026/12"
        );
        assert_eq!(
            stamp(today, datetime!(2027-02-01 00:00 +09:00), "").short,
            "1/1"
        );
        assert!(timestamp(0).is_none());
    }

    #[test]
    fn current_reply_moves_the_right_row_without_promoting_an_older_snapshot() {
        let a = Uuid::new_v4();
        let b = Uuid::new_v4();
        let c = Uuid::new_v4();
        let row = |id: Uuid, at: u64| -> Summary {
            serde_json::from_value(
                json!({"id":id,"title":"same","status":"idle","detail":"","activityAt":at}),
            )
            .unwrap()
        };
        let mut rows = [row(c, 50), row(b, 50), row(a, 20)];
        update(&mut rows, &row(a, 100));
        update(&mut rows, &row(a, 20));
        update(&mut rows, &row(Uuid::new_v4(), 110));
        assert_eq!(rows.each_ref().map(|r| r.id), [a, c, b]);
        assert_eq!(rows[0].activity_at, 100);
    }
}
