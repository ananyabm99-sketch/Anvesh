function apiErrorHandler(error, _req, res, next) {
  if (error && error.type === 'entity.parse.failed') {
    return res.status(400).json({
      status: 'error',
      message: 'Request body must contain valid JSON.',
    });
  }

  if (error && error.type === 'entity.too.large') {
    return res.status(413).json({
      status: 'error',
      message: 'Request body is too large.',
    });
  }

  next(error);
}

module.exports = apiErrorHandler;
