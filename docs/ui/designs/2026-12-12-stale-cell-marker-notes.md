# Stale cell marker: approved mockup notes

## Approval and build rulings

- The owner approved revision 2 on 2026-12-12, verbatim: "That stale-marker is approved".
- The repository stores each PNG of the Files table as `2026-12-12-stale-cell-marker-<file name>`.
- The repository does not store `mockup.html`. Its embedded font data fails the forbidden-term scan.
- Open point 1: a stale details button has no `title`. The accessible name carries both parts.
- Open point 2: the Users grid draws a stroke `sync` icon in the style of its eye icon.
- Open point 3: the details cell uses the Material tooltip. It shows centered below the cell.
- Open points 4 and 5 predate this mockup. They stay out of scope.
- The organization unit picker field is the Destination field of the update sheet. It keeps the label Destination.

# Stale cell marker: revised mockup

Date: 2026-12-12.
Status: revision 2, for owner approval.
It is not the built app.

## Source

Owner direction, 2026-12-12, verbatim:

> It should just be a slight border color to the cell like a pale yellow(that fits our palette). Then a mouse over tool tip tating the cell is stale and updating. Maybe a subtle animated highlight shimmer, very subtle.

Owner answers to the five questions of revision 1, 2026-12-12, verbatim:

> 1) A
> 2) Make the eyeball icon a refreshing icon with the marked border/animation callout/tooltip
> 3)yes
> 4) yes
> 5) make the color a bit stronger is OK. The icon change for the row should be a good visual hint too.

| Question                                                      | Answer                                                                             |
| ------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| 1. Tooltip text: A, B, or C                                   | A: "Out of date. Updating now."                                                    |
| 2. Cells that get the border                                  | The row details cell only. Its eye icon becomes a refreshing icon.                 |
| 3. The marker replaces the muted Device contact text          | Yes. Device contact shows in normal text.                                          |
| 4. Draft and conflict markers win over the stale marker       | Yes.                                                                               |
| 5. Ring contrast: accept as supplementary or strengthen       | Make the color a bit stronger. The icon change carries the state.                  |

Context: owner decision D.
The server returns cached stale data with a stale flag and starts a background sync job.
The client watches for the update and refetches.
The marker applies to the Devices grid, the Users grid, and the organization unit picker field.

## Files

| File                          | Content                                                                         |
| ----------------------------- | ------------------------------------------------------------------------------- |
| `mockup.html`                 | Self-contained mockup. Open it in a browser. Fonts are embedded.                |
| `01-light.png`                | Light theme. Grid, open tooltip, organization unit picker field.                |
| `02-dark.png`                 | Dark theme. Same states.                                                        |
| `03-tooltip-hover-light.png`  | Live hover tooltip on the row 7 sync icon, 2× scale.                            |
| `04-selected-stale-row.png`   | Stale selected row with the focused details cell, light and dark, 2× scale.     |
| `05-reduced-motion-light.png` | Light theme with `prefers-reduced-motion: reduce` emulated. No band.            |
| `06-shimmer-frames.png`       | Eight frames of one 3200 ms cycle on the details cell, light and dark, 4× scale. |
| `07-ou-field-hover-dark.png`  | Live hover tooltip on the organization unit picker field, dark theme.           |

The mockup toolbar switches theme (Light, Dark, Both) and motion (Shimmer, Reduced motion).
URL parameters set the same options: `?theme=dark&motion=reduced`.
Revision 2 removes the marker, scope, and tooltip-text controls and picker field variant B.

## States shown

| State                                    | Where                                                                       |
| ---------------------------------------- | --------------------------------------------------------------------------- |
| Current rows, eye icon                   | Rows 1, 3, 4, 6, 8, 9.                                                      |
| Stale row, tooltip shown open            | Row 2.                                                                      |
| Stale selected row, details cell focused | Row 5. Blue focus border and yellow ring together.                          |
| Stale row with a pending edit            | Row 7. The Annotated location cell keeps its DRAFT-02 pending marker.       |
| Organization unit picker field, stale    | Left card. The right card shows a current field for comparison.             |

All data is fictional.
Brands, serials, asset tags, and paths are invented.

## Final specification

### Icon

| Part        | Value                                                                                                     |
| ----------- | --------------------------------------------------------------------------------------------------------- |
| Glyph       | Material Symbols Outlined `sync`, weight 400. It replaces `visibility` on a stale row.                     |
| Size        | 24 px, as built (`.material-symbols-outlined` font size 24 px in `frontend/src/styles.scss:121-125`).      |
| Color       | `text/link`, as built. Light `#1556B0`, dark `#8AB4F8`.                                                   |
| Motion      | None. The icon does not turn. The shimmer carries the motion.                                             |
| Hit area    | The built `details-action` button: minimum 24 × 24 px, no padding, centered in the 56 px details column.   |
| Action      | Unchanged. Click or Enter opens the details (`detailsKeyHandler`, `device-columns.ts:435-443`).           |
| Group rows  | Unchanged. A group row shows no details button and no marker.                                             |

Reason for `sync`: the glyph shows two arrows in a circle, so it reads as a refresh in progress.
The marker follows a background sync job, and the glyph name matches that job.
The alternative `autorenew` reads the same at 24 px. The built app uses neither glyph today.
The `sync` glyph has less ink than the eye glyph at the same 24 px box: about 16 px wide against 22 px.
The mockup keeps the built 24 px size and does not enlarge the glyph.

### Border

| Part             | Value                                                                                 |
| ---------------- | ------------------------------------------------------------------------------------- |
| Cell             | The row details cell of a stale row. No other cell of the row gets a border.          |
| Ring             | 1 px inset `box-shadow` in `status/stale-border`, 2 px radius. No fill.               |
| Ring with focus  | 1 px gap in the row color, then the 1 px ring, inside the 1 px blue AG Grid focus border. |
| Light            | `#FABC33`: `status/warning` `#F9AB00` at 80% over `surface/card` `#FFFFFF`.            |
| Dark             | `#BA9F4E`: `status/warning-text` `#FDD663` at 70% over `surface/card` `#1E1E1E`.       |
| Previous values  | Light `#FBCD66` (60%), dark `#998344` (55%).                                          |

Measured contrast of the ring:

| Pair                                       | Revision 1 | Revision 2 |
| ------------------------------------------ | ---------- | ---------- |
| Light ring on `surface/card` `#FFFFFF`     | 1.50:1     | 1.71:1     |
| Light ring on the light selected row       | 1.28:1     | 1.46:1     |
| Light ring on the light hover row          | not measured | 1.54:1   |
| Dark ring on `surface/card` `#1E1E1E`      | 4.51:1     | 6.48:1     |
| Dark ring on the dark selected row         | 4.03:1     | 5.78:1     |
| Dark ring on the dark hover row            | not measured | 6.00:1   |

The light ring stays below 3:1 and acts as a supplementary cue.
The icon change carries the state, as the owner stated in answer 5.
The `sync` icon measures 7.02:1 light and 7.91:1 dark on `surface/card`.
It measures 6.47:1 light and 6.36:1 dark on the shimmer peak.

### Shimmer

| Part           | Value                                                                                      |
| -------------- | ------------------------------------------------------------------------------------------ |
| Layer          | A `::before` layer behind the icon, 1 px inside the cell edge. The icon never fades.        |
| Band           | Linear gradient at 100°: transparent, peak color, transparent. Band width 60% of the cell.  |
| Peak color     | Light `#F9AB00` at 12% alpha. Dark `#FDD663` at 9% alpha.                                   |
| Duration       | 3200 ms per cycle, infinite.                                                               |
| Motion         | The band crosses in the first 55% of the cycle (1760 ms) and rests for 1440 ms.            |
| Easing         | `cubic-bezier(0.4, 0, 0.2, 1)`                                                             |
| Sync           | All stale cells share one timeline, so the bands move together.                            |
| Reduced motion | `animation: none` and no band. The ring and the `sync` icon stay.                          |

The app needs its own reduced-motion rule for the shimmer.
The global rule in `frontend/src/styles.scss:147-154` shortens each animation to 0.01 ms but keeps `infinite`.
The reduced-motion rule must follow every shimmer rule in the cascade.
The mockup had this order fault in revision 1 for the picker field. Revision 2 corrects it.

### Tooltip

| Part      | Value                                                                                                   |
| --------- | ------------------------------------------------------------------------------------------------------- |
| Text      | "Out of date. Updating now."                                                                            |
| Host      | The row details cell of a stale row, and the stale organization unit picker field.                      |
| Trigger   | Pointer hover after 300 ms, and keyboard focus on the cell or the field.                                |
| Geometry  | Material plain tooltip: caption 12/16, 4 px radius, 4 × 8 px padding, 6 px below the cell.              |
| Colors    | Surface `text/primary`, text `surface/card`. This maps the Material inverse surface to existing tokens. |
| Native title | A stale details button has no `title`. A current details button keeps `title`, as built.             |

### Accessible name

| Grid    | Current row (as built)              | Stale row                                                   |
| ------- | ----------------------------------- | ----------------------------------------------------------- |
| Devices | `Open details for <serial>`         | `Open details for <serial>. Out of date. Updating now.`     |
| Users   | `Open details for <user name>`      | `Open details for <user name>. Out of date. Updating now.`  |

The details action comes first, so the button keeps its purpose.
The stale organization unit picker field carries "Out of date. Updating now." as a description.

### Device contact

The built grid mutes the stale Device contact text and shows the "Refreshing from Google" tooltip (`device-columns.ts:226-237`, `device-grid.ts:177-179`).
The marker replaces both.
Device contact shows in `text/primary` and has no stale tooltip.

### Precedence

Draft and conflict markers win over the stale marker on the same element.
The stale state then shows in the tooltip only.

- Grid: the rule does not apply in the grid. The details cell holds no edit. Data cells of a stale row get no stale marker. A draft or conflict cell keeps its DRAFT-02 marker unchanged (row 7).
- Organization unit picker field: the rule applies here. A field with an edit or conflict marker drops the ring and the shimmer. Hover and focus still show "Out of date. Updating now."

The stale marker stays distinct from DRAFT-02.
The conflict cell uses a 2 px full `status/warning` edge and a 14% fill (`device-grid.ts:191-195`).
The pending cell uses a 2 px `accent/default` edge and `surface/selected` (`device-grid.ts:181-185`).

### Organization unit picker field

The field keeps the gray `border/control` outline, so the 3:1 control boundary of UI-09 stays.
The ring sits 1 px inside the outline, with a 1 px `surface/card` gap.
The ring uses the revision 2 colors. The field has the same shimmer and tooltip as the details cell.
Revision 2 removes variant B. Variant B replaced the outline with the ring.

## Match to the built grid

| Property       | Built value                                                                    | Source                                                                       |
| -------------- | ------------------------------------------------------------------------------ | ---------------------------------------------------------------------------- |
| Theme          | AG Grid `themeQuartz` with accent, background, header, border, and text tokens | `frontend/src/app/devices/device-grid.ts:400-406`                            |
| Row height     | 42 px: max(icon 16, font 14) + spacing 8 × 3.25                                | AG Grid 36.2.0 core defaults. The grid sets no `rowHeight`.                  |
| Header         | 48 px, `surface/app`, weight 500                                               | `device-grid.ts:403`, AG Grid defaults                                       |
| Details column | 56 px wide, pinned left, after the checkbox                                    | `frontend/src/app/devices/device-columns.ts:387-405`                         |
| Details button | 24 × 24 px minimum, no padding, no border, `text/link`, 24 px glyph            | `frontend/src/app/devices/device-details-cell.ts:16-41`                      |
| Cell focus     | 1 px solid `accent/default` border on the cell                                 | AG Grid `rangeSelectionBorderColor`                                          |
| Selected row   | `accent/default` 12% over `surface/card`                                       | AG Grid `selectedRowBackgroundColor`                                         |
| Row hover      | `accent/default` 8% over `surface/card`                                        | AG Grid `rowHoverColor`                                                      |
| Footer count   | "Refreshing 3 of 1,248"                                                        | `frontend/src/app/entity-kit/entity-freshness.ts:42`                         |
| Field          | Outlined Material field with an `account_tree` suffix button                   | `frontend/src/app/devices/device-update-sheet.html:253-275`                  |

The Users grid has the same details column: 55 px wide (`frontend/src/app/users/user-columns.ts:393-419`).
Its button has the same 24 × 24 px hit area and color (`frontend/src/app/users/user-details-cell.ts:43-59`).
The Users eye is an inline stroke SVG, not the icon font. See open point 2.

## Tokens used

| Token                 | Light     | Dark      | Use in the mockup                                    |
| --------------------- | --------- | --------- | ---------------------------------------------------- |
| `surface/app`         | `#F8FAFC` | `#121212` | Page and grid header                                 |
| `surface/card`        | `#FFFFFF` | `#1E1E1E` | Grid rows, cards, tooltip text                       |
| `surface/selected`    | `#1A73E8` at 8% | `#1A73E8` at 14% | DRAFT-02 pending cell                 |
| `border/default`      | `#E2E8F0` | `#3A3A3A` | Row and frame separators                             |
| `border/control`      | `#80868B` | `#9AA0A6` | Field outline, checkbox outline                      |
| `accent/default`      | `#1A73E8` | `#1A73E8` | Cell focus border, checked checkbox, row tints       |
| `text/primary`        | `#202124` | `#E8EAED` | Cell text, tooltip surface                           |
| `text/secondary`      | `#5F6368` | `#9AA0A6` | Field label, footer                                  |
| `text/link`           | `#1556B0` | `#8AB4F8` | Eye and `sync` icons, buttons, footer links          |
| `status/warning`      | `#F9AB00` | `#F9AB00` | Source of the light ring and light shimmer           |
| `status/warning-text` | `#7A4E00` | `#FDD663` | Source of the dark ring and dark shimmer             |

New values for owner approval, not in `tokens.json`:

| Proposed token                | Light                    | Dark                     |
| ----------------------------- | ------------------------ | ------------------------ |
| `status/stale-border`         | `#FABC33`                | `#BA9F4E`                |
| `status/stale-shimmer` (peak) | `#F9AB00` at 12% alpha   | `#FDD663` at 9% alpha    |

## Rule IDs applied

| Rule     | Application                                                                                                  |
| -------- | ------------------------------------------------------------------------------------------------------------ |
| UI-04    | Colors derive from `status/warning` tokens. Contrast measured on card, hover, and selected surfaces.         |
| UI-05    | Tooltip text uses plain words.                                                                               |
| UI-06    | The cached values stay visible during refresh. The icon and the ring show the stale state.                   |
| UI-08    | Stale state: data stays. Selection and focus stay.                                                           |
| UI-09    | Shape change carries the state. Keyboard focus shows the tooltip. The accessible name states the stale state. Reduced motion stops the band. |
| UI-10    | Light and dark screenshots. Selected and hover surfaces checked.                                             |
| GRID-03  | The details column keeps its position, size, hit area, and action. Only the glyph changes.                   |
| DRAFT-02 | Draft and conflict cell markers stay unchanged and win over the stale marker.                                |
| JOB-02   | The refresh updates rows in place and keeps focus and selection.                                             |

## Validation

- Light and dark rendering: `01` and `02`, inspected at 1× and at 2× zoom. The `sync` icon reads as a different state from the eye. The ring shows clearly and stays quiet in both themes.
- Selected and focused stale cell: `04`. The blue focus border, the gap, and the ring stay separate in both themes.
- Hover tooltips: `03` and `07`, fully opaque, below the host.
- Shimmer: `06`. The band crosses between 8% and 40% of the cycle and stays soft. The icon stays sharp.
- Reduced motion: with `prefers-reduced-motion: reduce` emulated, the computed `::before` animation is `none` on the three stale details cells and on the picker field. The ring `box-shadow` stays (`rgb(250, 188, 51) 0 0 0 1px inset`). The `?motion=reduced` toggle gives the same result.
- Accessible name: read from the DOM. A stale button reads "Open details for FX7V9HJ3. Out of date. Updating now." and has no `title`. A current button reads "Open details for FX4Q7TB2" and keeps its `title`.
- Hit area: the stale and current buttons both measure 24 × 24 px at the same position.
- Screen reader check: not run.

## Open points

1. **Native title on stale rows.** The built details button sets `title` to its label. A stale row drops `title`, so the pointer shows only "Out of date. Updating now." The pointer no longer shows the details label on a stale row. Owner decision: accept, or show both lines in one tooltip.
2. **Users grid glyph.** The Users details cell draws the eye as an inline stroke SVG (stroke 1.6). The Material `sync` glyph is a filled shape. Owner decision: use the Material `sync` path in both grids, or draw a stroke `sync` icon that matches the Users eye.
3. **Tooltip component.** The built stale tooltip is the AG Grid tooltip, with a 2000 ms default show delay. Dialogs use the Material tooltip. The mockup shows the Material geometry with a 300 ms delay. Implementation must pick one component for the details cell.
4. **Row height.** UI-03 and `layout/row-height-grid` give 32 px. The built grid renders 42 px. This gap predates this proposal.
5. **Selected row.** The built selected row uses `accent/default` at 12%. `surface/selected` holds 8% light and 14% dark. This gap predates this proposal.
