/**
 * What a language leaves open about a book's style, for the window to offer.
 *
 * The table lives in the core, which writes it into every request; the window
 * reads the same one, so a choice on screen is always one the prompt knows.
 */
export {
  styleChoices, styleLabels, TONE_MAX,
  type BookStyle, type StyleChoice, type StyleChoices,
} from "../../core/translate/style-choices.js";
