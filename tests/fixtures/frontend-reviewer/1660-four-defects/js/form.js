function showFieldHint($input, text) {
    $('<div class="hint">').text(text).insertAfter($input);
}

function centerDialog($dialog) {
    var top = Math.max(0, ($(window).height() - $dialog.outerHeight()) / 2);
    var left = Math.max(0, ($(window).width() - $dialog.outerWidth()) / 2);
    $dialog.css({ top: top, left: left });
}

function showErrorDialog(message) {
    var $dialog = $('#error-dialog');
    $('#error-box').text(message).show();
    $dialog.show();
    centerDialog($dialog);
}

function hideErrorBox() {
    $('#error-box').hide();
}

$('#help-btn').on('click', function () {
    showErrorDialog('Usernames use letters, digits and underscores.');
});

$('#error-dialog').on('click', '#error-box', hideErrorBox);
