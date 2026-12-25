// 로그인 실패 처리. 아직 잠금 기능은 없다.
function locked(role, failures) {
  return false;
}
module.exports = { locked };
