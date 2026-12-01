<form id="profile-form">
  <div class="form-row">
    <label for="username">Username</label>
    <input type="text" id="username" name="username">
  </div>
  <button type="button" id="save-btn">Save</button>
  <button type="button" id="help-btn">Help</button>
</form>

<div id="error-dialog" class="dialog" style="position:absolute">
  <div id="error-box"><?= htmlspecialchars($errorMessage) ?></div>
  <div id="error-extra">Contact support if this continues.</div>
</div>

<script src="/js/form.js"></script>

<script>
$(document).ready(function () {
    function validateUsername(value) {
        return /^[a-z0-9_]{3,}$/.test(value);
    }

    $('#username').on('blur', function () {
        $(this).toggleClass('is-invalid', !validateUsername(this.value));
    });
});
</script>

<script>
$(document).ready(function () {
    $('#save-btn').on('click', function () {
        if (!validateUsername($('#username').val())) {
            showFieldHint($('#username'), 'Invalid username');
            return;
        }
        $('#profile-form').trigger('submit');
    });
});
</script>
