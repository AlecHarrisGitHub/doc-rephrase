// Runs in the Google Docs page before Docs starts. Asks Docs for "annotated canvas": an invisible
// copy of each line's text and position, which live checking needs to place underlines. Chrome's
// own reading mode makes the same request. If another extension already asked, leave it as it is.
if (!window._docs_annotate_canvas_by_ext) window._docs_annotate_canvas_by_ext = 'gbclkedaaghajjojbbhoplapmffdpcbm';
